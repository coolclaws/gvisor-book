# 第 5 章 runsc：OCI 兼容的容器运行时

> "Make each program do one thing well." —— Doug McIlroy, Unix Philosophy

## 5.1 OCI Runtime Specification 简介

在深入 `runsc` 的实现之前，我们需要理解它所遵循的标准——OCI Runtime Specification。OCI（Open Container Initiative）是 Linux 基金会下的一个项目，旨在制定容器运行时和镜像格式的开放标准。OCI Runtime Spec 定义了容器运行时必须实现的标准接口，包括容器的生命周期操作（create、start、kill、delete）、配置格式（`config.json`）、以及运行时的行为约束。

最广泛使用的 OCI 运行时实现是 `runc`，由 Docker 公司开源。`runc` 直接使用 Linux namespace 和 cgroup 来运行容器。`runsc`（"run sandboxed container"）是 gVisor 的 OCI 运行时实现，它遵循相同的标准接口，但在底层使用 Sentry 应用内核来执行容器中的程序。

为什么这么设计？遵循 OCI 标准让 `runsc` 可以无缝替换 `runc`，与 Docker、containerd、Kubernetes 等容器生态系统直接集成。用户只需要在容器运行时配置中将 `runc` 替换为 `runsc`，就能获得 gVisor 的安全隔离能力，而无需修改容器镜像或编排工具。这种"即插即用"的设计大幅降低了采用门槛。

## 5.2 runsc 的命令行结构

`runsc` 的入口点位于 `runsc/main.go`，使用 Go 的 `subcommands` 库实现命令行解析。它的命令结构直接映射了 OCI Runtime Spec 定义的操作：

```
runsc
├── create     # 创建容器（不启动）
├── start      # 启动已创建的容器
├── run        # 创建并启动容器（create + start）
├── kill       # 向容器发送信号
├── delete     # 删除容器
├── state      # 查询容器状态
├── exec       # 在运行中的容器内执行命令
├── ps         # 列出容器中的进程
├── pause      # 暂停容器
├── resume     # 恢复容器
├── checkpoint # 保存容器快照
├── restore    # 从快照恢复容器
├── boot       # 内部命令：启动 sandbox 进程
├── gofer      # 内部命令：启动 Gofer 进程
└── ...        # 其他辅助命令
```

每个子命令的实现位于 `runsc/cmd/` 目录下的对应文件中。例如，`create` 命令在 `runsc/cmd/create.go` 中，`start` 命令在 `runsc/cmd/start.go` 中。

需要特别注意的是 `boot` 和 `gofer` 两个命令——它们不是用户直接使用的命令，而是 `runsc` 在创建容器时内部调用的。`runsc create` 会 fork 两个子进程，分别执行 `runsc boot`（启动 Sentry sandbox）和 `runsc gofer`（启动 Gofer 文件系统代理）。

为什么这么设计？将 sandbox 和 gofer 作为独立的进程（而非线程）运行，是出于安全隔离的考虑。sandbox 进程（Sentry）和 gofer 进程运行在不同的 seccomp 策略下，拥有不同的权限集。即使其中一个被攻破，也不会直接危及另一个。独立进程还使得操作系统的资源限制（cgroup、rlimit）可以分别应用。

## 5.3 容器生命周期

### create：容器创建

当用户执行 `runsc create <container-id>` 时，`runsc/cmd/create.go` 中的 `Create.Execute()` 方法被调用。创建过程涉及以下步骤：

1. **解析 OCI 配置**：读取容器 bundle 目录中的 `config.json` 文件，解析出根文件系统路径、环境变量、挂载点、资源限制等信息。这由 `runsc/specutils/` 中的工具函数处理。

2. **创建容器状态目录**：在 `runsc` 的根目录（默认 `/run/runsc` 或由 `--root` 参数指定）下创建容器的状态目录，保存容器的元数据和 PID 文件。

3. **启动 Gofer 进程**：fork 一个子进程执行 `runsc gofer`。Gofer 进程会打开容器根文件系统的文件描述符，并通过 socket pair 与即将启动的 sandbox 进程建立通信通道。Gofer 的实现位于 `runsc/fsgofer/` 目录下。

4. **启动 Sandbox 进程**：fork 另一个子进程执行 `runsc boot`。sandbox 进程的启动逻辑由 `runsc/sandbox/sandbox.go` 中的 `Sandbox` 结构体管理。`boot` 命令（`runsc/cmd/boot.go`）会初始化 Sentry 内核：创建 `Loader` 实例（`runsc/boot/loader.go`），配置 Platform、内存管理、VFS、网络栈等。

5. **等待就绪信号**：sandbox 进程初始化完成后，通过控制通道（Unix domain socket）向 `runsc create` 发送就绪信号。此时容器处于"created"状态——Sentry 已经准备好，但应用程序的入口点尚未执行。

```
runsc create
    │
    ├── fork → runsc gofer (Gofer 进程)
    │            └── 打开根文件系统，等待 9P/LISAFS 请求
    │
    ├── fork → runsc boot (Sandbox/Sentry 进程)
    │            └── Loader.New() → Kernel 初始化 → 等待 start 命令
    │
    └── 等待 sandbox 就绪 → 写入容器状态 → 返回
```

### start：容器启动

`runsc start <container-id>` 通过控制通道向 sandbox 进程发送"start"命令。sandbox 进程收到命令后，调用 `Loader.startContainer()` 方法，最终触发 `Kernel.Start()` 启动 init 任务（PID 1）。此时，应用程序的入口点开始执行。

为什么这么设计？将 create 和 start 分为两个步骤是 OCI 规范的要求，这种分离有实际意义。在 Kubernetes 中，kubelet 需要在 create 之后、start 之前设置网络（通过 CNI 插件配置 veth pair 和 IP 地址）。如果 create 和 start 是原子操作，网络配置就无法在正确的时机介入。

### kill：发送信号

`runsc kill <container-id> <signal>` 向容器中的进程发送信号。这通过控制通道将信号传递给 sandbox 进程，sandbox 进程再将其传递给 Sentry 内核中对应的任务。

### delete：容器删除

`runsc delete <container-id>` 清理容器的所有资源。如果 sandbox 进程仍在运行，先发送 SIGKILL 终止它。然后清理容器的状态目录、cgroup 配置等。Gofer 进程在 sandbox 退出后会自动退出（因为通信 socket 被关闭）。

## 5.4 Sandbox 创建过程深析

sandbox 的创建是 `runsc` 中最复杂的流程，值得更详细地分析。`runsc/sandbox/sandbox.go` 中的 `Sandbox.createSandboxProcess()` 方法管理了整个过程。

首先，sandbox 进程需要被放入正确的 namespace 和 cgroup 中。`runsc` 会根据 OCI 配置创建新的 PID namespace、network namespace 等（或者加入已有的 namespace）。sandbox 进程自身运行在这些 namespace 中，但它不直接使用 namespace 来隔离应用程序——隔离由 Sentry 内核提供。namespace 主要用于限制 sandbox 进程本身的能力。

```go
// runsc/sandbox/sandbox.go (简化)
func (s *Sandbox) createSandboxProcess(conf *config.Config, ...) error {
    // 设置 namespace
    nss := filterNS(spec.Linux.Namespaces)

    // 配置 seccomp 过滤器
    // sandbox 进程只允许使用极少数系统调用

    // 设置用户/组
    // sandbox 进程以非 root 用户运行（如果配置允许）

    // 创建控制通道
    // 用于 runsc 命令与 sandbox 进程之间的通信

    // fork + exec runsc boot
    cmd := exec.Command(self, "boot", ...)
    cmd.Start()

    return nil
}
```

sandbox 进程启动后，`runsc/cmd/boot.go` 中的 `Boot.Execute()` 方法执行以下初始化：

1. 安装 seccomp 过滤器，严格限制 sandbox 进程可用的系统调用
2. 创建 `Loader` 实例，初始化 Sentry 内核
3. 建立与 Gofer 的通信通道（9P 或 LISAFS 协议）
4. 配置网络（创建 netstack 或设置 host 网络）
5. 进入事件循环，等待来自控制通道的命令

为什么这么设计？seccomp 过滤器是 gVisor 安全模型的关键一层。即使 Sentry 的 Go 代码被攻破，攻击者也无法调用过滤器不允许的系统调用。这就是前面章节提到的"纵深防御"——gVisor 不依赖任何单一的安全机制。

## 5.5 Gofer 进程

Gofer 是 gVisor 安全架构中的文件系统代理，其核心实现位于 `runsc/fsgofer/` 目录下。每个 sandbox 都有一个对应的 Gofer 进程。

Gofer 的职责是代替 Sentry 执行对宿主机文件系统的实际操作。Sentry 通过 9P 协议（后续版本迁移到 LISAFS 协议）向 Gofer 发送文件操作请求（open、read、write、stat 等），Gofer 在宿主机文件系统上执行这些操作并返回结果。

```
应用程序: open("/data/file.txt", O_RDONLY)
    ↓
Sentry (VFS2): 解析路径 → 发现需要访问宿主机文件系统
    ↓
9P/LISAFS 客户端: 序列化请求，发送到 Gofer
    ↓
Gofer (fsgofer): 在宿主机文件系统上执行 open()
    ↓
返回文件描述符（通过 SCM_RIGHTS）或文件内容
```

Gofer 进程同样受到严格的 seccomp 过滤和权限限制：

- 它只能访问容器配置中声明的挂载点
- 它运行在独立的 PID namespace 中
- 它的文件操作受到 OCI 配置中 readonly、noexec 等挂载选项的约束
- 它有自己的 seccomp 策略，只允许文件系统相关的系统调用

为什么这么设计？将文件系统访问隔离到独立进程而非在 Sentry 中直接操作宿主机文件系统，有两个关键原因。第一，安全性：Sentry 的 seccomp 策略不包含 `open`、`openat` 等可以访问任意文件的系统调用，因此即使 Sentry 被攻破，攻击者也无法直接打开宿主机上的文件。第二，审计性：所有文件系统操作都经过 Gofer 这个"窄腰"，使得安全审计和监控变得更加集中和可控。

值得注意的是，从 9P 迁移到 LISAFS 协议是 gVisor 的一个重要优化。9P 协议最初由 Plan 9 操作系统设计，虽然概念优雅但在高性能场景下存在局限。LISAFS 是 gVisor 团队设计的专用协议，针对容器文件系统访问模式进行了优化，支持批量操作和更高效的元数据传输。

## 5.6 与 containerd 的集成

在生产环境中，`runsc` 通常不是直接由用户调用，而是由 containerd（通过 containerd-shim）间接调用。gVisor 提供了一个 containerd shim（`shim/` 目录），实现了 containerd 的 runtime v2 接口。

集成的层次结构如下：

```
kubectl / docker
    ↓
containerd
    ↓
containerd-shim-runsc-v1 (gvisor shim)
    ↓
runsc create / start / kill / delete
    ↓
Sandbox (Sentry) + Gofer
```

当用户在 Kubernetes 中使用 gVisor 时，需要创建一个 `RuntimeClass` 资源，指定 handler 为 `runsc`。然后在 Pod spec 中引用这个 `RuntimeClass`。kubelet 将 Pod 的容器运行时请求路由到 containerd，containerd 通过 gVisor 的 shim 调用 `runsc`。

配置 Docker 使用 gVisor 更加直接——在 `/etc/docker/daemon.json` 中添加运行时配置：

```json
{
    "runtimes": {
        "runsc": {
            "path": "/usr/local/bin/runsc"
        }
    }
}
```

然后通过 `docker run --runtime=runsc` 即可使用 gVisor 运行容器。

为什么这么设计？gVisor 选择实现标准的 OCI 接口和 containerd shim 接口，而非创建自己的容器管理工具，是"不要重复发明轮子"原则的体现。容器编排生态系统已经非常成熟，gVisor 的价值在于提供更强的安全隔离，而非替代现有的管理工具。通过标准接口集成，gVisor 可以立即被现有的 Kubernetes 集群和 Docker 环境采用。

## 5.7 runsc 的配置与调优

`runsc` 提供了丰富的运行时配置选项，通过命令行标志传递。主要的配置项包括：

**平台选择**（`--platform`）：选择 `ptrace` 或 `kvm` 平台。如前文所述，KVM 平台性能更好但需要硬件支持。

**网络模式**（`--network`）：
- `sandbox`：使用 netstack（用户空间 TCP/IP 栈），隔离性最好
- `host`：使用宿主机网络栈，性能最好但隔离性降低
- `none`：无网络

**文件访问模式**（`--file-access`）：
- `exclusive`：假设文件系统独占访问，启用更激进的缓存
- `shared`：支持与宿主机或其他容器共享文件系统

**调试选项**：
- `--debug`：启用调试日志
- `--strace`：启用系统调用跟踪（使用 `pkg/sentry/strace/`）
- `--debug-log`：指定调试日志输出路径

这些配置选项在 `runsc/config/config.go` 中定义和管理。`Loader` 在初始化 Sentry 内核时会根据这些配置做出相应的选择。

为什么这么设计？提供灵活的配置选项让用户可以根据自己的安全需求和性能要求进行权衡。不是所有工作负载都需要最强的隔离——例如，一个内部的批处理任务可能使用 host 网络以获得最佳网络性能，而一个面向外部的 web 服务则应该使用 sandbox 网络以最大化安全性。

## 5.8 错误处理与可观测性

`runsc` 在容器生命周期的每个阶段都会记录详细的事件和错误信息。sandbox 进程的日志可以通过 `--debug-log` 标志导出到文件。gVisor 还支持通过 `--strace` 选项实时跟踪系统调用，这对于诊断应用程序在 gVisor 上的兼容性问题非常有用。

当应用程序使用了 gVisor 尚未实现的系统调用时，Sentry 会返回 `ENOSYS` 错误并在日志中记录一条警告。这些信息帮助 gVisor 开发团队确定下一步应该优先实现哪些系统调用。

`runsc debug` 命令（`runsc/cmd/debug.go`）提供了对运行中 sandbox 的诊断能力，包括导出 goroutine 栈、pprof 性能剖析数据、以及内核状态信息。这些功能都得益于 Sentry 运行在用户空间——Go 语言丰富的诊断工具可以直接使用。

## 本章小结

本章详细分析了 `runsc` 容器运行时的实现。`runsc` 遵循 OCI Runtime Specification，通过标准接口与 Docker 和 containerd 集成（`runsc/main.go`、`runsc/cmd/`）。容器创建过程中，`runsc` 启动两个独立进程——Sandbox（Sentry）和 Gofer——分别负责应用内核和文件系统代理。Gofer（`runsc/fsgofer/`）通过 9P/LISAFS 协议为 Sentry 提供受限的文件系统访问。容器生命周期的每个阶段（create、start、kill、delete）都有明确的职责划分和错误处理。`Loader`（`runsc/boot/loader.go`）作为 `runsc` 与 Sentry 内核之间的桥梁，负责将 OCI 配置翻译为内核初始化参数。整个设计遵循最小权限原则和纵深防御策略，每个进程都受到独立的 seccomp 策略和权限限制的保护。
