# 第 6 章 进程模型

> "进程是操作系统中最基本的抽象之一——它让程序相信自己独占了整台机器。"
> —— Remzi H. Arpaci-Dusseau,《Operating Systems: Three Easy Pieces》

gVisor 作为一个用户态内核，必须在不依赖宿主 Linux 内核进程管理的前提下，完整地实现 POSIX 进程语义。这意味着 Task、ThreadGroup、PID namespace、信号投递等概念全部需要在 Sentry 内部从零构建。本章将深入分析 gVisor 进程模型的核心数据结构与关键流程，探讨其设计背后的安全与兼容性考量。

## 6.1 Task：进程的基本单元

在 gVisor 的 Sentry 中，进程（或者更准确地说，线程）的基本抽象是 `Task` 结构体，定义在 `pkg/sentry/kernel/task.go` 中。每一个 `Task` 对应 Linux 中的一个线程（即一个调度实体），而不是一个传统意义上的"进程"。这一设计与 Linux 内核的 `task_struct` 理念一脉相承——Linux 内部并不区分进程和线程，它们都是 `task_struct`，只是共享资源的程度不同。

`Task` 结构体中包含了线程执行所需的全部状态：

- **寄存器上下文**（`Arch.Context64`）：保存用户态 CPU 寄存器状态，用于系统调用入口和返回时的上下文切换。
- **内存管理器**（`MemoryManager`）：指向该 Task 所属的地址空间，多个 Task 可以共享同一个 MemoryManager（线程语义）。
- **文件描述符表**（`FDTable`）：管理打开的文件描述符，同一 ThreadGroup 中的 Task 通常共享同一个 FDTable。
- **信号状态**：包括待处理信号队列、信号掩码、信号处理函数表等。
- **调度信息**：goroutine 绑定、运行状态、退出码等。

### 为什么这么设计

gVisor 选择以 Task 而非 Process 作为基本单元，有两个核心原因。第一，这与 Linux 的 `clone(2)` 语义天然对齐——`clone` 允许调用者精确控制哪些资源在父子之间共享，Task 粒度的抽象使得实现 `clone` 的各种 flag 组合变得直接而自然。第二，gVisor 运行在 Go runtime 之上，每个 Task 对应一个 goroutine，利用 Go 调度器来实现任务调度，避免了自行实现复杂的抢占式调度器。

## 6.2 ThreadGroup 与 TaskSet

`ThreadGroup` 定义在 `pkg/sentry/kernel/thread_group.go` 中，它对应 Linux 中"进程"的概念——即共享同一个 PID、信号处理器和退出状态的一组线程。一个 ThreadGroup 包含一个或多个 Task，其中第一个创建的 Task 是 leader。

ThreadGroup 的关键职责包括：

- **信号处理策略的共享**：同一个 ThreadGroup 中的所有 Task 共享 `SignalHandlers`，这与 POSIX 线程模型一致。当一个线程调用 `sigaction` 修改信号处理函数时，效果对整个 ThreadGroup 可见。
- **退出状态管理**：ThreadGroup 追踪所有成员 Task 的退出状态，当 leader 退出时，ThreadGroup 进入僵尸状态直到被父进程 `wait`。
- **进程级资源限制**：如 `RLIMIT_CPU` 等资源限制是以 ThreadGroup 为粒度进行统计和执行的。

`TaskSet` 定义在 `pkg/sentry/kernel/task_set.go` 中，是所有 Task 的全局容器。它维护了从 TID 到 Task 的映射关系，并提供了遍历、查找 Task 的能力。TaskSet 使用一把全局互斥锁（`TaskSet.mu`）来保护并发访问，这在大多数场景下是可接受的，因为 Task 的创建和销毁相对不频繁。

### 为什么这么设计

将 ThreadGroup 独立为一个结构体而非内嵌在 Task 中，是为了清晰地分离"线程级状态"和"进程级状态"。Linux 内核中这两类状态混杂在 `task_struct` 中，通过指针共享来表达，导致代码理解和维护的难度较高。gVisor 利用 Go 语言的结构化能力，将它们显式拆分，使得代码意图更加明确。

## 6.3 进程创建：clone 与 fork

进程创建是操作系统中最复杂的操作之一。在 gVisor 中，`clone` 系统调用的实现位于 `pkg/sentry/syscalls/linux/sys_thread.go`，最终调用 `Task.Clone()` 方法（定义在 `pkg/sentry/kernel/task_clone.go`）。

`Clone` 方法根据传入的 `CloneOptions` 来决定哪些资源需要复制、哪些需要共享：

1. **`CLONE_VM`**：如果设置，子 Task 共享父 Task 的 MemoryManager（线程语义）；否则复制一份新的地址空间（fork 语义）。
2. **`CLONE_FILES`**：如果设置，共享 FDTable；否则复制。
3. **`CLONE_SIGHAND`**：如果设置，共享 SignalHandlers；否则复制。
4. **`CLONE_THREAD`**：如果设置，子 Task 加入父 Task 的 ThreadGroup；否则创建一个新的 ThreadGroup。
5. **`CLONE_NEWPID`** 等 namespace 相关 flag：创建新的 PID namespace。

`fork(2)` 本质上就是不带任何 `CLONE_*` 共享 flag 的 `clone` 调用。`vfork(2)` 则会设置 `CLONE_VM` 和 `CLONE_VFORK`，让父 Task 阻塞直到子 Task 调用 `exec` 或退出。

创建 Task 的核心流程如下：

```
Clone() -> 根据 flags 复制或共享资源
        -> 分配新的 TID
        -> 创建 Task 结构体
        -> 启动对应的 goroutine
        -> 将 Task 注册到 TaskSet
```

每个 Task 的执行循环在 `task_run.go` 中定义，它本质上是一个状态机：`Task.run()` 方法在一个 goroutine 中不断执行，处理系统调用、信号、调度等事件。

### 为什么这么设计

gVisor 严格遵循 Linux 的 `clone` flag 语义，而不是简化为仅支持 `fork` 和 `pthread_create`，是因为真实的 Linux 应用（尤其是 C runtime 和容器内的各种工具）会使用多种 flag 组合。例如，`posix_spawn` 的实现可能使用 `CLONE_VM | CLONE_VFORK`。兼容性要求 gVisor 不能走捷径。

## 6.4 exec：程序替换

`execve` 系统调用的实现位于 `pkg/sentry/syscalls/linux/sys_thread.go` 中的 `Execve` 函数。exec 的核心流程包括：

1. **加载可执行文件**：通过 VFS 层打开目标文件，使用 `loader` 包（`pkg/sentry/loader/`）解析 ELF 格式，处理 `#!` 脚本解释器。
2. **替换地址空间**：销毁当前 MemoryManager，创建新的 MemoryManager，将 ELF 段映射到新地址空间。
3. **重置信号状态**：将所有被设置为捕获的信号处理函数重置为默认行为（`SIG_DFL`），这是 POSIX 规范要求的。
4. **关闭 `O_CLOEXEC` 文件描述符**：遍历 FDTable，关闭标记了 close-on-exec 的文件描述符。
5. **设置辅助向量**（auxiliary vector）：包括 `AT_ENTRY`、`AT_PHDR`、`AT_RANDOM` 等信息，放置在新栈上。

exec 的复杂性在于它是一个"要么全部成功，要么什么都不改"的操作。如果在中途失败（例如 ELF 解析错误），必须能够回退。gVisor 的实现策略是先在新的 MemoryManager 中完成所有准备工作，只有在一切就绪后才用新的替换旧的。

## 6.5 线程本地存储（TLS）

线程本地存储的实现依赖于架构特定的寄存器。在 x86-64 上，gVisor 使用 `FS` 段基址寄存器来实现 TLS，这与 Linux 内核的做法一致。`clone` 时如果设置了 `CLONE_SETTLS` flag，新 Task 的 FS base 会被设置为用户指定的值。

`arch_state_x86.go`（位于 `pkg/sentry/arch/` 下）中保存了 TLS 相关的寄存器状态。当 Task 切换执行时（进入和离开用户态），这些寄存器会被正确地保存和恢复。

## 6.6 信号投递

信号是 Unix 进程间通信的基础机制。gVisor 中的信号实现分布在多个文件中，核心逻辑在 `pkg/sentry/kernel/task_signals.go`。

信号投递的关键路径：

1. **发送信号**：`Task.SendSignal()` 或 `ThreadGroup.SendSignal()` 将信号加入目标的待处理队列。对于线程定向信号（如 `tgkill`），直接加入目标 Task 的队列；对于进程定向信号（如 `kill`），加入 ThreadGroup 的共享队列。
2. **信号处理时机**：Task 在从系统调用返回时、被中断时检查是否有待处理信号。这在 `task_run.go` 的执行循环中完成。
3. **信号处理执行**：如果有用户定义的处理函数，gVisor 会在用户态栈上构建 signal frame（`sigcontext`），然后跳转到处理函数。处理函数返回时通过 `rt_sigreturn` 系统调用恢复原始上下文。

### 为什么这么设计

gVisor 完整实现了 Linux 的信号语义，包括实时信号的排队、`SA_SIGINFO` 的 `siginfo_t` 传递等细节。这是因为许多程序（如 JVM、Node.js）依赖信号来实现关键功能（如 GC 安全点、异步 I/O 通知）。如果信号语义不完整，这些程序将无法正常运行。

## 6.7 PID Namespace

PID namespace 的实现位于 `pkg/sentry/kernel/pid_namespace.go`。每个 PID namespace 维护了一个独立的 PID 分配空间和 TID-to-Task 映射表。

gVisor 的 PID namespace 支持嵌套——子 namespace 中的进程在父 namespace 中有一个不同的 PID。这对容器场景至关重要：容器内的 init 进程看到自己的 PID 是 1，但在宿主 namespace 中它可能是任意值。

`Task.tg.pidns` 字段指向该 Task 所属的 PID namespace。当 `clone` 时设置 `CLONE_NEWPID`，新 Task 会被放入一个新创建的子 PID namespace。

## 6.8 Task 调度

与传统内核不同，gVisor 不实现自己的 CPU 调度器。每个 Task 运行在一个独立的 goroutine 中，调度完全委托给 Go runtime 的调度器。这是一个极具实用主义的设计决策：

- Go 的 goroutine 调度器已经是一个成熟的 M:N 调度器，支持抢占、work stealing 等特性。
- 自行实现调度器不仅工作量巨大，还需要处理与 Go runtime 的交互问题。
- gVisor 的目标是安全隔离而非极致性能，Go 调度器的性能对于大多数容器工作负载是足够的。

Task 的状态转换在 `pkg/sentry/kernel/task_run.go` 中通过 `taskRunState` 接口实现。每个状态是一个实现了 `execute` 方法的结构体，返回下一个状态，形成状态机：

- `runApp`：执行用户态代码
- `runSyscallAfterPtraceEventClone`：处理 clone 后的 ptrace 事件
- `runSyscallAfterSyscallEnterStop`：处理 ptrace 系统调用进入停止
- `runInterrupt`：处理中断和信号
- `runExit`：Task 退出

这种状态机设计使得 Task 的生命周期管理清晰而可测试。每个状态转换都是显式的，便于追踪和调试。

### 为什么这么设计

委托调度给 Go runtime 是 gVisor 最重要的架构决策之一。这意味着 gVisor 不需要管理内核线程、处理定时器中断、实现优先级调度等复杂逻辑。代价是失去了对调度策略的细粒度控制（例如不能完美实现 `SCHED_FIFO` 或 `SCHED_RR`），但对绝大多数容器化应用来说，这是一个合理的权衡。

## 本章小结

本章分析了 gVisor 进程模型的核心设计。Task 作为基本执行单元，与 goroutine 一一对应；ThreadGroup 聚合了进程级语义；TaskSet 提供全局管理能力。进程创建通过 `clone` 的 flag 组合实现了 fork、vfork、线程创建等多种语义。exec 实现了完整的程序替换流程，信号投递覆盖了 POSIX 规范的各种细节，PID namespace 支持了容器化场景。最关键的设计决策是将调度委托给 Go runtime，这既简化了实现，又保持了足够的功能性。整个进程模型的设计体现了 gVisor 的核心哲学：在用户态尽可能完整地模拟 Linux 内核语义，同时充分利用 Go 语言和 runtime 的能力来降低实现复杂度。
