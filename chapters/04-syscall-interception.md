# 第 4 章 系统调用拦截机制（ptrace vs KVM）

> "All problems in computer science can be solved by another level of indirection." —— David Wheeler

## 4.1 拦截的必要性

Sentry 作为用户空间内核，面临一个根本性的技术挑战：应用程序执行 `syscall` 指令时，CPU 会自动将控制权转移到宿主机内核的系统调用入口点。如果不加干预，应用程序的系统调用会直接由宿主机内核处理，完全绕过 Sentry。因此，gVisor 必须有一种机制来"拦截"这些系统调用，将控制权重定向到 Sentry。

这就是 Platform 接口的核心职责。gVisor 提供了两种拦截机制：**ptrace** 和 **KVM**。两者在实现原理上截然不同，但通过 Platform 接口向 Sentry 暴露统一的语义。

为什么这么设计？提供两种平台实现而非只有一种，是因为它们适用于不同的场景。ptrace 平台不需要任何特殊的硬件或内核模块支持，兼容性最好，适合开发和测试环境。KVM 平台利用硬件虚拟化技术，性能更好，但需要访问 `/dev/kvm` 设备。在生产环境中，通常优先使用 KVM 平台。

## 4.2 Platform 接口定义

Platform 接口定义在 `pkg/sentry/platform/platform.go` 中，是 Sentry 与底层拦截机制之间的抽象层。

```go
// pkg/sentry/platform/platform.go
type Platform interface {
    NewAddressSpace(any) (AddressSpace, <-chan struct{}, error)
    NewContext(ctx context.Context) Context
    SupportsAddressSpaceIO() bool
    CooperativelySchedulesAddressSpace() bool
    MapUnit() uint64
    MinUserAddress() hostarch.Addr
    MaxUserAddress() hostarch.Addr
    // ...
}
```

其中最关键的是两个方法：

- `NewAddressSpace()` 创建一个新的地址空间，用于管理应用程序的虚拟内存布局。
- `NewContext()` 创建一个执行上下文，提供了 Sentry 与应用程序代码之间切换的能力。

`Context` 接口定义了核心的切换方法：

```go
type Context interface {
    Switch(ctx context.Context, mm MemoryManager, ac *arch.Context64, cpu int32) (*linux.SignalInfo, hostarch.AccessType, error)
    PullFullState(as AddressSpace, ac *arch.Context64) error
    FullStateChanged()
    Interrupt()
}
```

`Switch()` 方法是整个拦截机制的核心入口。它将 CPU 控制权从 Sentry 切换到应用程序，等待应用程序触发系统调用或异常，然后将控制权切换回 Sentry。返回值包括可能产生的信号信息和内存访问类型等元数据。

为什么这么设计？`Context` 接口的 `Switch` 方法被设计为同步阻塞的——调用 `Switch` 后，当前 goroutine 会一直阻塞直到应用程序触发事件。这简化了 Sentry 的系统调用循环：它只需要在一个 `for` 循环中反复调用 `Switch`，处理返回的事件，然后再次 `Switch`。这种设计将复杂的异步事件处理转化为了简单的同步流程。

## 4.3 ptrace 平台：基于调试器的拦截

ptrace 平台的实现位于 `pkg/sentry/platform/ptrace/` 目录下。它利用 Linux 的 `ptrace` 系统调用——这个最初为调试器设计的机制——来拦截应用程序的系统调用。

### 工作原理

ptrace 平台为每个应用程序任务创建一个"stub"进程（也称为 tracee）。这个 stub 进程是一个真实的 Linux 进程，但它的唯一目的是作为应用程序代码的执行容器。Sentry 通过 `ptrace` 系统调用 attach 到 stub 进程，使用 `PTRACE_SYSEMU` 选项来拦截所有系统调用。

`PTRACE_SYSEMU` 是 `PTRACE_SYSCALL` 的变体，最初为 User-Mode Linux（UML）项目引入。它与 `PTRACE_SYSCALL` 的关键区别在于：`PTRACE_SYSEMU` 会在系统调用执行**之前**停止 tracee，并且**不会真正执行**这个系统调用。这正是 gVisor 需要的——它需要拦截系统调用，自己处理，然后恢复应用程序执行，而不是让宿主机内核处理。

具体流程如下：

1. Sentry 调用 `Context.Switch()`，将应用程序的寄存器状态（通过 `PTRACE_SETREGS` 或 `PTRACE_SETREGSET`）加载到 stub 进程，然后调用 `PTRACE_SYSEMU` 让 stub 进程继续执行。
2. stub 进程在应用程序的虚拟地址空间中执行用户代码。
3. 当应用程序执行 `syscall` 指令时，`PTRACE_SYSEMU` 机制在系统调用入口处拦截执行，stub 进程暂停，控制权返回 Sentry。
4. Sentry 通过 `PTRACE_GETREGS` 读取寄存器状态，解析系统调用号和参数，在用户空间处理这个系统调用。
5. 处理完毕后，Sentry 将返回值写入寄存器，再次调用 `PTRACE_SYSEMU` 恢复执行。

### 地址空间管理

ptrace 平台的地址空间管理相对直接：stub 进程拥有一个真实的 Linux 进程地址空间。Sentry 通过 `process_vm_writev` 和 `process_vm_readv` 系统调用来读写 stub 进程的内存空间，或者通过共享内存映射来实现高效的内存访问。

地址空间的创建和销毁对应于 stub 进程的 fork 和退出。当 Sentry 需要创建新的地址空间（例如 `execve` 时），它会 fork 一个新的 stub 进程。

### 性能特征

ptrace 平台的主要性能瓶颈在于**每次系统调用都需要至少两次上下文切换**（Sentry → stub → Sentry）。`PTRACE_SYSEMU` 涉及多次 `wait`/`ptrace` 系统调用，每次都是一个完整的用户态到内核态的切换。对于系统调用密集型工作负载，这个开销是显著的。

为什么这么设计？尽管 ptrace 平台性能不如 KVM，它仍然是 gVisor 的默认平台。原因是它的兼容性最好——不需要硬件虚拟化支持，不需要 `/dev/kvm` 访问权限，甚至可以在虚拟机内部运行（嵌套虚拟化支持不佳的环境中）。对于许多 I/O 密集型工作负载（而非 CPU / syscall 密集型），ptrace 的性能损失是可以接受的。

## 4.4 KVM 平台：基于硬件虚拟化的拦截

KVM 平台的实现位于 `pkg/sentry/platform/kvm/` 目录下。它直接使用 Linux KVM 接口（`/dev/kvm`）来利用 CPU 的硬件虚拟化扩展（Intel VT-x 或 AMD-V），实现更高效的系统调用拦截。

### 工作原理

KVM 平台的核心思路是：将应用程序的代码放在虚拟化的 guest 模式（VMX non-root mode）下执行，而 Sentry 运行在 host 模式（VMX root mode）。当应用程序执行 `syscall` 指令时，gVisor 通过特殊的中断处理机制使 guest 产生 VM exit，控制权自动返回到 Sentry。

但 gVisor 的 KVM 平台与传统的 KVM 虚拟机有一个根本区别：**它没有运行 guest kernel**。传统 KVM 虚拟机在 guest 的 ring 0 运行一个完整的 Linux 内核，guest 应用程序在 ring 3 执行。gVisor 的 KVM 平台在 guest 的 ring 0 运行了一小段自定义代码（`pkg/sentry/platform/kvm/ring0/` 目录），这段代码的唯一职责是在应用程序执行系统调用时触发 VM exit。应用程序代码在 guest 的 ring 3 执行。

`ring0` 目录中的代码是用 Go 和少量汇编编写的，实现了以下功能：

- 设置 GDT（Global Descriptor Table）和 IDT（Interrupt Descriptor Table）
- 处理 ring 3 → ring 0 的切换（当应用程序执行 `syscall` 时）
- 通过 CPUID 或 HLT 指令触发 VM exit，将控制权返回给 Sentry

具体流程如下：

1. Sentry 调用 `Context.Switch()`，通过 `ioctl(KVM_RUN)` 将 vCPU 切换到 guest 模式，执行应用程序代码（guest ring 3）。
2. 应用程序执行 `syscall` 指令，CPU 从 guest ring 3 切换到 guest ring 0（gVisor 的 ring0 代码）。
3. ring0 代码识别出这是一个系统调用，执行 HLT 指令触发 VM exit。
4. 控制权返回 Sentry（host 用户空间），`ioctl(KVM_RUN)` 返回，exit reason 为 `KVM_EXIT_HLT`。
5. Sentry 从 VCPU 的寄存器状态中读取系统调用号和参数，处理系统调用。
6. 处理完毕后，将返回值写入寄存器，再次调用 `ioctl(KVM_RUN)` 恢复执行。

### 地址空间管理

KVM 平台通过 EPT（Extended Page Tables，Intel）或 NPT（Nested Page Tables，AMD）管理 guest 的物理地址到 host 虚拟地址的映射。Sentry 使用 `ioctl(KVM_SET_USER_MEMORY_REGION)` 来配置这些映射。

这意味着 KVM 平台不需要真实的 Linux 进程来承载应用程序的地址空间——vCPU 在 guest 模式下直接使用 EPT/NPT 管理的内存。这带来了一个重要优势：**内存映射的变更不需要宿主机内核的 mmap/munmap 系统调用**，只需要更新 EPT/NPT 表项即可。

### 性能特征

KVM 平台的主要优势在于 VM exit/entry 的开销远小于 ptrace 的上下文切换。在现代 CPU 上，一次 VM exit + VM entry 的延迟约为几百纳秒到几微秒，而 ptrace 的 `wait` + `PTRACE_SYSEMU` 组合涉及完整的内核调度路径，延迟更高。

对于系统调用密集型工作负载，KVM 平台可以比 ptrace 平台快数倍。但对于 I/O 密集型工作负载（系统调用频率较低），两者的差距会缩小。

为什么这么设计？gVisor 选择在 KVM 的 ring 0 运行自定义代码而非完整的 guest kernel，是一个精妙的设计决策。它既利用了硬件虚拟化带来的性能优势（高效的 ring 3 → ring 0 切换），又避免了传统虚拟机的复杂性和资源开销（不需要 guest kernel、不需要独立的内存分配）。这种"轻量级虚拟化"的方式完美契合了 gVisor"应用内核"的定位。

## 4.5 上下文切换的细节

无论使用哪种平台，`Context.Switch()` 的调用都发生在 Sentry 的任务循环中。`pkg/sentry/kernel/task_run.go` 中定义了任务的运行状态机，其核心是一个 `for` 循环：

```go
// pkg/sentry/kernel/task_run.go (简化)
func (t *Task) run() {
    for {
        switch state := t.doStep(); state {
        case taskRunApp:
            // 切换到应用程序执行
            t.doSyscallEnter()
        case taskRunInterrupt:
            // 处理中断
        case taskRunExit:
            return
        }
    }
}
```

在 `taskRunApp` 状态下，`Switch()` 被调用。当 `Switch()` 返回时，Sentry 检查返回原因：

- **系统调用**：寄存器中包含系统调用号和参数，进入 `doSyscall()` 处理。
- **页错误**：应用程序访问了未映射的地址，Sentry 的内存管理器（`mm.MemoryManager`）尝试处理这个错误——可能需要分配物理页、设置页表映射、或者发送 SIGSEGV 信号。
- **信号**：外部信号（如 SIGTERM）需要被传递给应用程序。Sentry 设置信号帧（signal frame），修改寄存器使应用程序跳转到信号处理器。
- **中断**：Sentry 自身请求中断应用程序执行（例如，有挂起的 Go runtime 工作需要处理）。

为什么这么设计？将上下文切换的结果分为明确的几种情况，使得任务的运行逻辑变得清晰可预测。每种情况都有确定的处理路径，不会出现歧义。这种状态机式的设计也使得代码更容易测试和调试。

## 4.6 两种平台的对比

| 维度 | ptrace | KVM |
|------|--------|-----|
| 实现位置 | `pkg/sentry/platform/ptrace/` | `pkg/sentry/platform/kvm/` |
| 依赖 | 仅需 Linux ptrace | 需要 `/dev/kvm` |
| 拦截机制 | `PTRACE_SYSEMU` | VM exit (ring 0 → host) |
| 地址空间 | 真实 Linux 进程 | EPT/NPT 映射 |
| syscall 延迟 | 较高（多次内核切换） | 较低（VM exit/entry） |
| 嵌套虚拟化 | 支持良好 | 需要嵌套 VT-x 支持 |
| 调试便利性 | 较好 | 较差（guest 模式难以调试） |
| 适用场景 | 开发 / 测试、无 KVM 环境 | 生产环境 |

为什么这么设计？提供两种平台让 gVisor 能够适应广泛的部署场景。在 Google Cloud 上，gVisor 使用 KVM 平台以获得最佳性能。在不支持 KVM 的环境中（如某些 CI 系统或嵌套虚拟化不可用的虚拟机内），ptrace 平台提供了可靠的回退方案。Platform 接口的存在使得未来可以轻松添加新的拦截机制（例如基于 AMD SEV 或 Intel TDX 的机密计算支持）。

## 4.7 SyscallTable：系统调用的注册与分发

当 Platform 将控制权返回给 Sentry 后，系统调用号需要被映射到具体的处理函数。这由 `SyscallTable` 完成。

`SyscallTable` 定义在 `pkg/sentry/kernel/syscalls.go` 中。它本质上是一个以系统调用号为索引的查找表，每个条目包含处理函数、系统调用名称以及参数解码信息（用于 strace）。

系统调用处理函数的签名统一为：

```go
type SyscallFn func(t *Task, sysno uintptr, args arch.SyscallArguments) (uintptr, *SyscallControl, error)
```

每个处理函数接收当前任务、系统调用号和参数，返回结果值、可选的控制指令（如 `ctrlStopAndReinvokeSyscall`），以及错误信息。

对于 amd64 Linux，系统调用表在 `pkg/sentry/syscalls/linux/linux64.go` 中注册：

```go
// pkg/sentry/syscalls/linux/linux64.go (简化)
var AMD64 = &kernel.SyscallTable{
    Table: map[uintptr]kernel.Syscall{
        0:   syscalls.Supported("read", Read),
        1:   syscalls.Supported("write", Write),
        2:   syscalls.Supported("open", Open),
        // ...
        59:  syscalls.Supported("execve", Execve),
        // ...
    },
}
```

系统调用被标记为不同的支持级别：`Supported`（完全支持）、`PartiallySupported`（部分支持，某些参数组合可能未实现）、`Undocumented`（未文档化但已实现）。未列出的系统调用默认返回 `ENOSYS`。

为什么这么设计？显式的支持级别标记让开发者和用户都能清楚地知道哪些系统调用可以使用、哪些有已知限制。这比简单的"实现了就能用"更加透明。`SyscallTable` 使用 `map` 而非固定大小数组，这使得可以只注册实际实现的系统调用，对于 arm64 等不同架构可以有不同的表。

## 4.8 Sysemu 的历史与 gVisor 的贡献

`PTRACE_SYSEMU` 最早由 User-Mode Linux（UML）项目引入 Linux 内核，用于在用户空间运行完整的 Linux 内核。gVisor 复用了这个机制，但与 UML 的用途截然不同——gVisor 不是在用户空间运行一个完整的 Linux 内核，而是运行一个精简的应用内核。

gVisor 团队也向 Linux 内核贡献了与 ptrace 和 KVM 相关的改进。例如，`PTRACE_SYSEMU` 在处理 `restart_syscall`（用于可重启的系统调用，如被信号中断的 `nanosleep`）时的行为修复，以及 KVM 在处理某些 CPUID 叶子节点时的改进。

这种与上游 Linux 内核的互动体现了 gVisor 作为 Linux 生态系统一部分的定位——它不是要替代 Linux 内核，而是建立在 Linux 内核提供的强大原语之上的一个安全增强层。

## 本章小结

本章详细分析了 gVisor 的两种系统调用拦截机制。Platform 接口（`pkg/sentry/platform/platform.go`）定义了统一的抽象层，`Context.Switch()` 是核心的控制权切换方法。ptrace 平台通过 `PTRACE_SYSEMU` 在系统调用执行前拦截，实现简单但每次切换开销较大。KVM 平台利用硬件虚拟化，在 guest ring 0 运行轻量级的自定义代码（`pkg/sentry/platform/kvm/ring0/`），通过 VM exit 机制实现更高效的拦截。两种平台适用于不同场景，ptrace 兼容性好适合开发环境，KVM 性能高适合生产环境。系统调用被拦截后，通过 `SyscallTable`（`pkg/sentry/kernel/syscalls.go`）分发到具体的处理函数（`pkg/sentry/syscalls/linux/`）。这种分层的架构设计使得 Sentry 内核代码与底层拦截机制完全解耦，为未来扩展新的平台实现留下了空间。
