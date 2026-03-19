# 第13章 seccomp 过滤器的应用

> "The principle of least privilege requires that every module must be able to access only the information and resources that are necessary for its legitimate purpose." —— Jerome Saltzer

在上一章中，我们讨论了 gVisor 的纵深防御策略，其中 seccomp-bpf 过滤器是关键的一层。然而，gVisor 对 seccomp 的应用方式与传统容器截然不同。传统容器使用 seccomp 来限制容器进程可以执行的系统调用，而 gVisor 则将 seccomp 应用于 Sentry 自身——限制这个 "用户空间内核" 能够向宿主发出的系统调用。这是一种更深层次的防护策略，即使 Sentry 本身被攻陷，攻击者仍然面临 seccomp 过滤器的限制。

## 13.1 seccomp-bpf 基础

seccomp（Secure Computing Mode）是 Linux 内核提供的一种沙箱机制。最初的 seccomp（strict mode）极其严格，只允许 `read`、`write`、`exit` 和 `sigreturn` 四个系统调用。后来引入的 seccomp-bpf 模式则灵活得多，它允许用户通过 BPF（Berkeley Packet Filter）程序来定义自定义的过滤规则。

BPF 程序是一种运行在内核中的微型虚拟机上的字节码程序。在 seccomp 场景下，每当进程执行系统调用时，内核会将系统调用号和参数传递给 BPF 程序，由 BPF 程序决定是否允许该调用。BPF 程序可以返回以下动作之一：

- `SECCOMP_RET_ALLOW`：允许系统调用继续执行。
- `SECCOMP_RET_KILL_THREAD`：终止当前线程。
- `SECCOMP_RET_KILL_PROCESS`：终止整个进程。
- `SECCOMP_RET_TRAP`：发送 SIGSYS 信号。
- `SECCOMP_RET_ERRNO`：使系统调用返回指定的错误码。
- `SECCOMP_RET_TRACE`：通知 ptrace tracer。

seccomp 过滤器有一个关键特性：**它是单向的**。一旦安装，过滤器不能被移除或放宽，只能叠加更严格的过滤器。这确保了即使攻击者获得了代码执行能力，也无法解除已安装的 seccomp 限制。

为什么这么设计？seccomp 的不可逆性是其安全价值的基石。如果过滤器可以被运行时修改或移除，那么它就无法提供真正的安全保障。这种设计源于一个安全原则：安全机制应该在被保护实体无法控制的层面上实施。

## 13.2 gVisor 中的 seccomp 实现

gVisor 的 seccomp 过滤器实现位于 `pkg/seccomp/` 目录下。这个包提供了一套完整的工具链，用于生成和安装 BPF 过滤器程序。

### 13.2.1 过滤器生成框架

`pkg/seccomp/` 的核心是一个 BPF 程序生成器。与手工编写 BPF 字节码不同，gVisor 采用了一种高级抽象来描述过滤规则，然后将其编译为 BPF 指令序列。

```go
// pkg/seccomp/seccomp.go
// SyscallRules 定义了系统调用级别的过滤规则
type SyscallRules map[uintptr][]Rule
```

`SyscallRules` 是一个从系统调用号到规则列表的映射。每个 `Rule` 可以对系统调用的参数进行匹配检查。例如，可以定义规则允许 `mmap` 调用但要求 `PROT_EXEC` 标志不被设置。

这种高级抽象的好处在于，开发者不需要直接操作 BPF 字节码就能定义复杂的过滤规则。gVisor 的 BPF 编译器（`pkg/seccomp/seccomp_rules.go`）负责将这些规则转换为高效的 BPF 程序。

```go
// 规则可以包含参数匹配条件
rules := seccomp.SyscallRules{
    syscall.SYS_MMAP: {
        {
            seccomp.MatchAny{},       // addr
            seccomp.MatchAny{},       // length
            seccomp.MaskedEqual(       // prot - 禁止 PROT_EXEC
                unix.PROT_EXEC,
                0,
            ),
        },
    },
}
```

为什么这么设计？直接编写 BPF 字节码不仅容易出错，而且难以维护和审计。通过提供声明式的规则定义接口，gVisor 使得安全规则更加透明和可审计。BPF 编译器的正确性只需要验证一次，之后所有基于此框架定义的规则都能自动获得正确的 BPF 实现。

### 13.2.2 BPF 程序优化

生成的 BPF 程序需要在每次系统调用时执行，因此其性能至关重要。`pkg/seccomp/` 中的编译器采用了几种优化策略：

**二分查找分派**：当允许的系统调用数量较多时，编译器会生成基于二分查找的分派逻辑，而不是线性遍历。这将匹配时间从 O(n) 降低到 O(log n)。

**参数检查融合**：对于同一个系统调用的多个规则，编译器会尝试合并兼容的参数检查条件，减少生成的 BPF 指令数量。

**热路径优先**：最常用的系统调用（如 `read`、`write`、`futex`）被放在分派树的顶部，减少匹配所需的跳转次数。

为什么这么设计？BPF 程序有指令数量限制（经典 BPF 限制为 4096 条指令），同时每次系统调用都会执行过滤器。如果过滤器程序过于庞大或低效，会对整个系统的性能产生显著影响。通过这些优化，gVisor 确保安全检查的开销在可接受范围内。

## 13.3 Sentry 的系统调用白名单

Sentry 进程的 seccomp 白名单定义在 `runsc/boot/filter/` 目录下。这些规则精确描述了 Sentry 在运行时需要使用的每一个宿主系统调用。

### 13.3.1 白名单的组成

白名单中的系统调用大致可以分为以下几类：

**基本进程操作**：
- `exit_group`、`rt_sigreturn`、`rt_sigaction` —— 进程生命周期和信号处理
- `clone`、`gettid`、`getpid` —— 线程管理

**内存管理**：
- `mmap`、`munmap`、`mprotect`、`madvise`、`brk` —— 虚拟内存操作
- `mincore`、`msync` —— 内存状态查询和同步

**文件描述符操作**：
- `read`、`write`、`pread64`、`pwrite64`、`readv`、`writev` —— 基本 I/O
- `openat`、`close`、`dup`、`dup3` —— 文件描述符管理
- `fcntl`、`fstat`、`fstatfs` —— 文件属性操作

**同步与等待**：
- `futex`、`epoll_wait`、`epoll_ctl`、`ppoll` —— 同步原语和 I/O 多路复用

**平台特定**：
- `ioctl`（限制特定的命令码）—— KVM 平台需要
- `ptrace` —— ptrace 平台需要

### 13.3.2 参数级过滤

白名单不仅限于系统调用号级别，还在参数级别进行过滤。例如：

```go
// runsc/boot/filter/config.go (示意)
syscall.SYS_IOCTL: {
    {
        fd,                          // KVM 文件描述符
        seccomp.EqualTo(KVM_RUN),    // 只允许 KVM_RUN 命令
    },
    {
        fd,
        seccomp.EqualTo(KVM_SET_USER_MEMORY_REGION),
    },
},
```

对于 `ioctl` 这种参数高度多态的系统调用，仅允许系统调用号是不够的——需要精确到允许哪些 `ioctl` 命令码。这种细粒度的过滤确保了即使攻击者能够调用 `ioctl`，也只能执行 gVisor 预期的操作。

为什么这么设计？粗粒度的过滤（仅基于系统调用号）会留下太多攻击空间。以 `ioctl` 为例，不同的命令码对应完全不同的内核代码路径，其安全风险也截然不同。通过参数级过滤，gVisor 确保每个被允许的系统调用都被限制在最小必要的使用范围内。

## 13.4 纵深防御中的角色

seccomp 过滤器在 gVisor 的纵深防御体系中扮演着"最后一道防线"的角色。让我们通过一个假设的攻击场景来理解其价值：

1. 攻击者在容器内运行恶意代码。
2. 恶意代码发现了 Sentry 中的一个逻辑漏洞（例如某个系统调用处理函数中的 bug）。
3. 通过利用该漏洞，攻击者在 Sentry 进程内获得了有限的代码执行能力。
4. 攻击者尝试执行 `execve` 来在宿主上启动一个 shell。
5. **seccomp 过滤器拒绝了 `execve` 调用**，因为它不在白名单中。
6. 攻击者尝试使用 `socket` + `connect` 建立反向 shell。
7. **seccomp 过滤器拒绝了 `socket` 调用**（在不使用宿主网络时）。
8. 攻击失败。

即使没有 seccomp 过滤器，攻击者仍然需要先突破 Sentry（这本身就很困难，因为 Go 的内存安全特性）。但 seccomp 提供了额外的保护，确保即使 Sentry 被攻陷，攻击者能造成的损害也被严格限制。

为什么这么设计？安全工程中有一个原则叫 "假设突破"（assume breach）。优秀的安全设计会假设每一层防护都可能被突破，并确保即使某层失效，整体安全性不会完全丧失。seccomp 过滤器正是基于 "假设 Sentry 被突破" 的前提来设计的。

## 13.5 启动序列中的过滤器安装

seccomp 过滤器的安装时机至关重要。过滤器必须在 Sentry 完成所有初始化步骤之后、开始处理不可信输入之前安装。安装过早会阻止必要的初始化操作，安装过晚则会留下安全窗口。

gVisor 的启动序列大致如下：

```
1. runsc 进程启动
2. 创建 Sentry 进程（sandbox 进程）
3. Sentry 完成初始化：
   a. 设置平台后端（KVM/ptrace）
   b. 建立与 Gofer 的通信通道
   c. 初始化内核数据结构
   d. 加载容器镜像配置
4. **安装 seccomp 过滤器** <-- 关键时间点
5. 开始执行容器应用程序
```

过滤器安装的代码路径位于 `runsc/boot/loader.go` 中。在 `Loader` 的 `Run` 方法中，经过必要的初始化后会调用 seccomp 安装函数：

```go
// runsc/boot/loader.go (示意)
func (l *Loader) Run() error {
    // ... 初始化工作 ...

    // 安装 seccomp 过滤器
    if err := l.installSeccompFilters(); err != nil {
        return err
    }

    // 开始执行应用程序
    // ...
}
```

为什么这么设计？初始化阶段可能需要执行一些在运行时不需要的系统调用（例如打开特定文件、设置 KVM 设备等）。如果过早安装过滤器，就需要将这些仅在初始化时使用的系统调用也加入白名单，这会不必要地扩大运行时的攻击面。通过在初始化完成后安装过滤器，gVisor 确保运行时的白名单是最小的。

## 13.6 平台特定的过滤器差异

不同的平台后端需要不同的系统调用。gVisor 的过滤器生成框架支持根据平台类型动态调整白名单。

### KVM 平台

KVM 平台需要与 `/dev/kvm` 设备交互，因此白名单中包含特定的 `ioctl` 命令码：

- `KVM_CREATE_VM`
- `KVM_CREATE_VCPU`
- `KVM_RUN`
- `KVM_SET_USER_MEMORY_REGION`
- `KVM_GET_REGS` / `KVM_SET_REGS`

这些 `ioctl` 命令通过参数级过滤被精确控制，确保 Sentry 不能发出其他类型的 `ioctl` 调用。

### ptrace 平台

ptrace 平台需要 `ptrace` 系统调用来控制 stub 进程，白名单中包含：

- `ptrace`（特定的 ptrace 请求类型）
- `wait4`（等待 stub 进程状态变化）
- `kill` / `tgkill`（发送信号到 stub 进程）

### systrap 平台

systrap 平台使用共享内存进行系统调用拦截，需要的额外系统调用较少，但可能需要特定的内存映射权限。

```go
// runsc/boot/filter/config.go (示意)
func syscallFilters(platform string) seccomp.SyscallRules {
    rules := commonRules()
    switch platform {
    case "kvm":
        rules.Merge(kvmRules())
    case "ptrace":
        rules.Merge(ptraceRules())
    case "systrap":
        rules.Merge(sysTrapRules())
    }
    return rules
}
```

为什么这么设计？按平台定制过滤器体现了最小权限原则的精确应用。KVM 平台不需要 `ptrace` 调用，ptrace 平台不需要 KVM 的 `ioctl` 调用。通过动态组合过滤器规则，每种平台配置都获得了最小必要的系统调用集合。

## 13.7 过滤器的测试与验证

seccomp 过滤器的正确性至关重要——过于宽松会削弱安全性，过于严格则会导致 Sentry 运行时崩溃。gVisor 采用了多种方式来确保过滤器的正确性。

**单元测试**：`pkg/seccomp/` 目录下包含了 BPF 程序生成器的单元测试，验证生成的 BPF 字节码是否正确实现了预期的过滤逻辑。

**集成测试**：gVisor 的集成测试套件（`test/syscalls/`）在实际的 seccomp 环境下运行，确保所有受支持的系统调用在过滤器安装后仍能正常工作。

**模糊测试**：BPF 程序生成器的部分代码经过模糊测试（fuzzing），以发现边界情况下的 bug。

**审计与代码审查**：对白名单的任何修改（添加或移除系统调用）都需要经过严格的代码审查，并附带安全影响分析。

为什么这么设计？seccomp 过滤器是安全关键代码，任何错误都可能导致安全降级或可用性问题。多层次的测试和验证策略确保了过滤器在各种条件下都能正确运行。

## 13.8 与传统容器 seccomp 的对比

理解 gVisor 的 seccomp 策略与传统容器 seccomp 策略的区别，有助于把握 gVisor 安全模型的独特之处。

**传统容器方式**：seccomp profile 直接应用于容器内的应用程序进程。Docker 默认的 seccomp profile 允许约 250 个系统调用（在总共约 330 个中）。应用程序直接面对宿主内核，seccomp 是主要的系统调用过滤机制。

**gVisor 方式**：seccomp 过滤器应用于 Sentry 进程，而不是容器内的应用程序。容器内的应用程序的系统调用首先被 Sentry 拦截和处理（这一层完全由 gVisor 控制），然后 Sentry 在执行自身逻辑时受到 seccomp 过滤器的限制（仅约 70 个系统调用）。

这意味着 gVisor 实际上有 **两层** 系统调用过滤：

1. **Sentry 层**：Sentry 决定如何响应容器的系统调用。未实现的系统调用直接返回 `ENOSYS`。
2. **seccomp 层**：Sentry 自身被限制在约 70 个宿主系统调用的范围内。

两层过滤的组合效果远超任何单层过滤器所能提供的安全性。

## 本章小结

seccomp-bpf 过滤器是 gVisor 纵深防御策略中不可或缺的一环。通过将 seccomp 应用于 Sentry 自身而非容器应用，gVisor 创造了一种独特的双层过滤架构。`pkg/seccomp/` 中的 BPF 程序生成器提供了声明式的规则定义接口和优化的字节码生成，`runsc/boot/filter/` 中的白名单精确定义了每种平台配置所需的最小系统调用集合。过滤器在启动序列的恰当时机安装，确保运行时白名单的最小化。这种设计使得即使 Sentry 被攻陷，攻击者仍然面临严格的系统调用限制，从而大幅增加了成功攻击的难度。
