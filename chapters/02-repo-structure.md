# 第 2 章 Repo 结构与子系统划分

> "Any organization that designs a system will produce a design whose structure is a copy of the organization's communication structure." —— Melvin Conway

## 2.1 Monorepo 策略

gVisor 采用单一代码仓库（monorepo）的策略，所有组件——从应用内核 Sentry，到网络协议栈 netstack，再到容器运行时 runsc——都存放在同一个 Git 仓库中。这个仓库托管在 GitHub 的 `google/gvisor` 路径下，使用 Apache 2.0 许可证。

为什么这么设计？monorepo 对于 gVisor 这样高度耦合的系统级项目至关重要。Sentry 内核依赖网络协议栈，网络协议栈依赖底层的内存管理原语，而 runsc 需要与 Sentry 和 Gofer 保持接口一致。如果将这些组件拆分到不同仓库，跨仓库的原子性变更和版本同步将成为严重的工程负担。monorepo 确保了一次 commit 可以同时修改所有相关组件，避免了"钻石依赖"等常见的多仓库问题。

gVisor 仓库的顶层目录结构如下：

```
gvisor/
├── pkg/           # 核心库代码
├── runsc/         # OCI 容器运行时
├── tools/         # 构建和开发工具
├── test/          # 集成测试和系统测试
├── images/        # 测试用 Docker 镜像
├── benchmarks/    # 性能基准测试
├── shim/          # containerd shim 集成
├── webhook/       # Kubernetes admission webhook
├── WORKSPACE      # Bazel 工作空间配置
└── BUILD          # 顶层构建文件
```

## 2.2 核心目录：pkg/

`pkg/` 目录是 gVisor 的核心，包含了绝大多数库代码。理解这个目录的组织结构，就等于理解了 gVisor 的子系统划分。

### pkg/sentry/ —— 应用内核

`pkg/sentry/` 是整个项目的核心，实现了用户空间应用内核的所有功能。它的子目录结构直接映射了一个操作系统内核的主要子系统：

- `pkg/sentry/kernel/` —— 内核核心，包含 `Kernel` 结构体（定义在 `kernel.go`）、任务（Task）管理、线程组（ThreadGroup）、会话（Session）等。这是 Sentry 的"大脑"。
- `pkg/sentry/syscalls/linux/` —— Linux 系统调用的具体实现。每个文件通常对应一组相关的系统调用，例如 `sys_read.go`、`sys_write.go`、`sys_mmap.go` 等。
- `pkg/sentry/vfs/` —— VFS2 虚拟文件系统框架。这是 gVisor 对原始 VFS 实现的重大重写，提供了更好的性能和兼容性。
- `pkg/sentry/fsimpl/` —— 各种文件系统的具体实现，如 `tmpfs/`、`proc/`、`sys/`、`devtmpfs/`、`overlay/` 等。
- `pkg/sentry/mm/` —— 内存管理子系统，实现了虚拟内存区域（VMA）管理、页表操作和内存映射。
- `pkg/sentry/platform/` —— 平台抽象层，定义了 `Platform` 接口（在 `platform.go` 中），以及 `ptrace` 和 `kvm` 两种实现。
- `pkg/sentry/socket/` —— socket 实现，包括基于 netstack 的 socket 和 host socket 两种模式。
- `pkg/sentry/arch/` —— 架构相关代码，处理 amd64 和 arm64 的差异。
- `pkg/sentry/strace/` —— 系统调用跟踪工具，用于调试和诊断。

为什么这么设计？这种目录组织直接反映了操作系统内核的经典分层结构。任何有 Linux 内核开发经验的工程师都能快速定位代码。同时，子目录之间的依赖关系大致遵循自底向上的原则：`arch` 和 `platform` 在最底层，`kernel` 在中间层，`syscalls` 在最上层。这种分层降低了模块间的耦合度。

### pkg/tcpip/ —— 网络协议栈

`pkg/tcpip/` 实现了一个完整的用户空间 TCP/IP 协议栈，内部称为 netstack。这是 gVisor 中最大也最独立的子系统之一，它甚至可以脱离 gVisor 独立使用（Fuchsia 操作系统也使用了 netstack）。

```
pkg/tcpip/
├── stack/          # 协议栈核心，NIC 管理
├── transport/      # 传输层协议
│   ├── tcp/        # TCP 实现
│   ├── udp/        # UDP 实现
│   ├── icmp/       # ICMP 实现
│   └── raw/        # 原始 socket
├── network/        # 网络层协议
│   ├── ipv4/       # IPv4
│   └── ipv6/       # IPv6
├── link/           # 链路层
│   ├── fdbased/    # 基于文件描述符的链路层
│   └── loopback/   # 回环设备
├── header/         # 协议头解析
├── buffer/         # 缓冲区管理
└── adapters/       # 与 Sentry socket 层的适配
```

为什么这么设计？在用户空间实现完整的 TCP/IP 协议栈而非复用宿主机的网络栈，是出于安全考虑。如果 Sentry 直接使用宿主机的 socket 系统调用，就等于将宿主机内核的网络子系统完全暴露给了应用程序。netstack 确保了网络数据包的处理完全在 gVisor 的控制之下。这也是性能开销的一个主要来源——netstack 的 TCP 实现在吞吐量和延迟上都不如 Linux 内核的成熟实现，但安全隔离的收益被认为值得这个代价。

### pkg/abi/ 与 pkg/bits/

`pkg/abi/linux/` 包含了 Linux ABI（Application Binary Interface）的常量定义，如系统调用号、信号常量、ioctl 命令等。这些定义直接对应 Linux 内核的 UAPI 头文件。`pkg/bits/` 提供了位操作的工具函数。

### pkg/sync/ 与 pkg/atomicbitops/

`pkg/sync/` 提供了定制的同步原语，是 Go 标准库 `sync` 包的增强版本。gVisor 需要更精细的锁控制和死锁检测能力，因此实现了自己的 `Mutex`、`RWMutex` 等类型。`pkg/atomicbitops/` 提供了原子位操作，常用于状态标志管理。

### pkg/safemem/ 与 pkg/safecopy/

这两个包处理内存安全问题。`pkg/safemem/` 提供了安全的内存操作抽象，`pkg/safecopy/` 实现了不会导致 SIGSEGV 崩溃的内存复制操作。在内核编程中，访问用户空间内存时随时可能发生页错误，这些工具包让 Go 代码能够安全地处理这种情况。

## 2.3 运行时目录：runsc/

`runsc/` 目录实现了 OCI 兼容的容器运行时，是用户与 gVisor 交互的入口。

```
runsc/
├── main.go          # 入口点，命令行解析
├── cmd/             # 子命令实现
│   ├── create.go    # create 命令
│   ├── start.go     # start 命令
│   ├── run.go       # run 命令
│   ├── kill.go      # kill 命令
│   ├── delete.go    # delete 命令
│   └── ...          # 其他命令
├── boot/            # sandbox 启动逻辑
│   ├── loader.go    # 内核加载器
│   └── ...
├── container/       # 容器状态管理
├── config/          # 运行时配置
├── fsgofer/         # Gofer 文件系统代理
├── sandbox/         # sandbox 进程管理
└── specutils/       # OCI spec 工具函数
```

`runsc/boot/loader.go` 中的 `Loader` 结构体是连接 `runsc` 和 Sentry 的桥梁。当 `runsc boot` 命令被执行时（这个命令由 `runsc create` 内部调用，不对用户暴露），`Loader` 负责初始化 Sentry 内核、设置文件系统、配置网络，并最终启动应用程序。

## 2.4 构建系统：Bazel

gVisor 使用 Bazel 作为构建系统，工作空间定义在仓库根目录的 `WORKSPACE` 文件中。每个包含 Go 源码的目录都有一个 `BUILD` 文件（有些使用 `BUILD.bazel` 命名），声明了该目录中的构建目标和依赖关系。

为什么这么设计？gVisor 选择 Bazel 而非 Go 标准的 `go build` 工具链，有几个重要原因：

1. **跨语言支持**：gVisor 不仅包含 Go 代码，还有汇编代码（用于平台层的 context switch）、Protocol Buffer 定义、以及少量 C 代码。Bazel 能够统一管理这些不同语言的构建。
2. **精确依赖管理**：Bazel 要求显式声明每个目标的依赖，这使得构建具有高度的可重现性和增量性。对于 gVisor 这样的大型项目，精确的依赖图可以显著减少重新编译的范围。
3. **测试基础设施**：gVisor 的测试套件非常庞大，包括单元测试、集成测试和系统测试（运行在真实的 Linux 系统调用上）。Bazel 的测试缓存和并行执行能力对此至关重要。
4. **代码生成**：gVisor 大量使用代码生成技术，例如 `go_marshal` 工具可以自动生成结构体的序列化 / 反序列化代码，避免手动编写容易出错的 marshal 逻辑。这些生成器通过 Bazel 规则集成到构建流程中。

`tools/` 目录包含了 gVisor 特有的构建工具和 Bazel 规则：

- `tools/go_marshal/` —— 自动生成 Go 结构体与内存之间的 marshal 代码
- `tools/go_stateify/` —— 自动生成 checkpoint/restore 所需的状态保存代码
- `tools/nogo/` —— Go 静态分析检查器，在构建时发现常见错误

## 2.5 测试体系：test/

gVisor 的测试体系分为多个层次，反映了不同的测试粒度和目标。

`test/syscalls/` 目录包含了大量的系统调用兼容性测试。这些测试用 C++ 编写（使用 Google Test 框架），直接调用 Linux 系统调用并验证行为是否符合预期。它们既可以在 gVisor sandbox 中运行（验证兼容性），也可以在原生 Linux 上运行（作为基准对照）。

`test/runner/` 提供了测试运行框架，能够在不同的运行时（runc、runsc with ptrace、runsc with KVM）下执行相同的测试用例。

`test/perf/` 和 `benchmarks/` 包含性能基准测试，用于跟踪 gVisor 的性能变化。

为什么这么设计？系统调用兼容性测试使用 C++ 而非 Go 编写，这是一个有意的选择。因为 Go runtime 本身会在背后调用许多系统调用（用于 goroutine 调度、内存管理等），用 Go 编写的测试难以精确控制系统调用的行为。C++ 测试可以更直接地测试单个系统调用的语义。

## 2.6 子系统之间的依赖关系

gVisor 各子系统之间的依赖关系形成了一个有方向的层次结构，理解这个结构对于阅读源码至关重要。

最底层是**平台和架构层**：`pkg/sentry/platform/` 和 `pkg/sentry/arch/` 提供了硬件抽象，不依赖其他 Sentry 子系统。

其上是**基础设施层**：`pkg/sync/`、`pkg/safemem/`、`pkg/safecopy/`、`pkg/abi/` 等工具包被几乎所有其他子系统使用。

中间层是**内核核心**：`pkg/sentry/kernel/` 依赖平台层和基础设施层，提供了任务管理和内核状态管理。`pkg/sentry/mm/` 提供内存管理，依赖平台层进行实际的页表操作。

再上层是**子系统实现**：`pkg/sentry/vfs/` 依赖内核层的任务上下文，`pkg/tcpip/` 则相对独立，只在与 Sentry socket 层集成时产生耦合。

最上层是**系统调用入口**：`pkg/sentry/syscalls/linux/` 中的每个系统调用实现都会调用上述各层的功能。

```
syscalls/linux/
      ↓
  kernel/  ←→  vfs/  ←→  fsimpl/
      ↓           ↓
    mm/       tcpip/
      ↓
  platform/  +  arch/
      ↓
  基础设施层 (sync, safemem, abi...)
```

为什么这么设计？这种分层依赖结构确保了各子系统可以相对独立地开发和测试。例如，netstack 的 TCP 实现可以脱离 Sentry 单独进行单元测试；VFS2 可以使用 mock 的 platform 进行测试。这种可测试性对于一个操作系统内核级别的项目来说极其重要——传统的 Linux 内核代码因为高度耦合而非常难以进行单元测试。

## 2.7 代码风格与约定

gVisor 的代码库遵循一些值得注意的约定：

- Go 包名遵循标准的 Go 命名规范，简短且有意义
- 与 Linux 内核交互的常量和结构体名称尽量保持与 Linux UAPI 头文件一致，方便交叉参考
- `pkg/abi/linux/` 中的类型定义通常带有详细注释，引用了对应的 Linux 内核源码位置
- 锁的获取顺序在关键结构体的注释中有明确说明，使用 `// +checklocks` 注解来进行静态检查

## 本章小结

本章详细介绍了 gVisor 仓库的组织结构和子系统划分。gVisor 采用 monorepo 策略，核心代码位于 `pkg/` 目录下，按操作系统内核的经典分层方式组织。`pkg/sentry/` 实现了应用内核，`pkg/tcpip/` 实现了独立的网络协议栈，`runsc/` 提供了 OCI 兼容的容器运行时。Bazel 构建系统统一管理了跨语言构建、代码生成和测试执行。各子系统之间形成了清晰的层次依赖关系，底层是平台和架构抽象，中间是内核核心，上层是系统调用实现。这种结构既反映了操作系统的经典设计，又充分利用了 Go 语言的包管理机制，使得一个复杂的内核级项目能够保持良好的可维护性。
