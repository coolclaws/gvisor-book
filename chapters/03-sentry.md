# 第 3 章 Sentry：用户空间内核的核心

> "Simplicity is prerequisite for reliability." —— Edsger W. Dijkstra

## 3.1 Sentry 的角色

如果将 gVisor 比作一台虚拟的计算机，那么 Sentry 就是它的操作系统内核。不同于传统内核运行在 CPU 的特权模式（ring 0）下，Sentry 作为一个普通的用户空间进程运行。它拦截应用程序发出的每一个系统调用，解析参数，执行相应的内核逻辑，然后将结果返回给应用程序。

这看起来像是做了一件"多余"的事情——为什么不直接让宿主机内核处理系统调用？答案在第 1 章已经讨论过：减少攻击面。Sentry 自身只使用约 20-30 个宿主机系统调用（主要是内存映射、文件描述符操作和 futex 等基础操作），而它向应用程序暴露了超过 200 个 Linux 系统调用的实现。这意味着应用程序看到的"内核接口"与宿主机真正的内核之间隔着一层完整的翻译层。

Sentry 的源码主要分布在 `pkg/sentry/` 目录下，总代码量超过 20 万行 Go 代码。在本章中，我们将聚焦于 Sentry 的核心骨架：`Kernel` 结构体、任务（Task）生命周期、系统调用处理流程以及与 Platform 接口的关系。

## 3.2 Kernel 结构体：内核状态的容器

`pkg/sentry/kernel/kernel.go` 中定义的 `Kernel` 结构体是整个 Sentry 的核心数据结构。它持有应用内核的全部全局状态，相当于 Linux 内核中分散在各个全局变量中的状态的集中化管理。

```go
// pkg/sentry/kernel/kernel.go
type Kernel struct {
    // platform 提供了底层的系统调用拦截和内存管理能力
    platform    platform.Platform

    // mf 是内存文件，管理 Sentry 的物理内存分配
    mf          *pgalloc.MemoryFile

    // tasks 包含所有任务（线程）的信息
    tasks       *TaskSet

    // rootUserNamespace 是根用户命名空间
    rootUserNamespace *auth.UserNamespace

    // rootNetworkNamespace 是根网络命名空间
    rootNetworkNamespace *inet.Namespace

    // globalInit 是 PID 1 所在的线程组
    globalInit  *ThreadGroup

    // syslog 提供内核日志功能
    syslog      syslog

    // runningTime 跟踪内核运行时间
    cpuClock    ktime.Clock

    // vfs 是虚拟文件系统
    vfs         *vfs.VirtualFilesystem

    // ... 更多字段
}
```

为什么这么设计？将所有内核状态集中到一个结构体中有几个好处。首先，它使得内核的生命周期管理变得清晰——创建一个 `Kernel` 实例就是创建一个完整的内核环境，销毁它就是清理所有资源。其次，这种设计天然支持多实例——理论上可以在同一个进程中运行多个 `Kernel` 实例（虽然实际上每个 sandbox 进程只运行一个）。最后，它为 checkpoint/restore（快照恢复）功能提供了便利，因为所有需要持久化的状态都可以通过遍历 `Kernel` 结构体来找到。

对比 Linux 内核，Linux 将内核状态分散在大量的全局变量和 per-CPU 变量中（如 `init_task`、`init_nsproxy`、`init_fs` 等）。gVisor 选择集中化管理是因为它不需要像 Linux 那样处理 per-CPU 优化——Sentry 运行在用户空间，Go 的 goroutine 调度器已经处理了 CPU 亲和性的问题。

## 3.3 Kernel 的初始化：从 Loader 到 Start

理解 Sentry 的启动流程，需要从 `runsc/boot/loader.go` 中的 `Loader` 结构体说起。当 `runsc boot` 命令执行时（这是 sandbox 进程的入口点），`Loader.New()` 函数负责创建和配置 `Kernel` 实例。

初始化过程大致如下：

1. **Platform 初始化**：根据配置选择 ptrace 或 KVM 平台，调用 `platform.Lookup()` 获取对应的 `Platform` 实现。
2. **MemoryFile 创建**：通过 `pgalloc.NewMemoryFile()` 创建内存文件，这是 Sentry 内存管理的基础。它通常使用 `memfd_create` 系统调用创建一个匿名文件，然后在其上进行内存分配。
3. **Kernel 实例创建**：调用 `kernel.NewKernel()` 创建 `Kernel` 结构体，设置平台、内存文件、时钟等基本组件。
4. **VFS 初始化**：创建 `vfs.VirtualFilesystem`，注册各种文件系统类型（tmpfs、proc、sys 等），挂载根文件系统。
5. **网络配置**：根据配置创建网络栈——使用 netstack（用户空间 TCP/IP 栈）或 passthrough（直接使用宿主机网络栈）。
6. **初始任务创建**：创建 PID 1 的 `ThreadGroup`，设置其命名空间、文件描述符表、信号处理器等。

当所有初始化完成后，`Loader.run()` 调用 `Kernel.Start()` 方法启动内核。这个方法的实现值得仔细阅读（位于 `pkg/sentry/kernel/kernel.go`）：

```go
// pkg/sentry/kernel/kernel.go
func (k *Kernel) Start() error {
    // 启动后台 goroutine，如时间更新、内存回收等
    // ...

    // 启动 init 任务（PID 1）
    // 这会触发应用程序入口点的执行
    // ...
}
```

`Kernel.Start()` 启动了多个后台 goroutine，包括时间管理器（定期更新 VDSO 页面中的时间信息）、内存回收器（异步释放不再需要的内存页面）等。然后它启动 init 任务，这个任务会执行容器的入口点程序（即用户指定的 `ENTRYPOINT` 或 `CMD`）。

为什么这么设计？整个初始化过程被精心地分成了多个阶段，每个阶段都有明确的前置条件。这种显式的阶段划分使得错误处理更加清晰——如果某个阶段失败，系统可以准确报告问题并进行回滚。同时，`Loader` 和 `Kernel` 的分离也体现了关注点分离的原则：`Loader` 处理配置和外部交互（如从 runsc 接收参数），`Kernel` 专注于内核逻辑。

## 3.4 任务（Task）与线程模型

在 gVisor 中，每个应用程序线程都对应一个 `Task` 结构体（定义在 `pkg/sentry/kernel/task.go` 中）。`Task` 是 Sentry 中最核心的运行时实体，它包含了线程的所有状态信息。

```go
// pkg/sentry/kernel/task.go
type Task struct {
    // tg 是该任务所属的线程组
    tg          *ThreadGroup

    // tc 保存了任务的架构相关状态（寄存器等）
    tc          TaskContext

    // mm 是该任务的内存管理器
    mm          *mm.MemoryManager

    // fdTable 是文件描述符表
    fdTable     *FDTable

    // signalMask 是当前的信号掩码
    signalMask  linux.SignalSet

    // syscallFilters 是 seccomp 过滤器
    syscallFilters []bpf.Program

    // ... 更多字段
}
```

每个 `Task` 在运行时由一个专用的 goroutine 驱动。这是 gVisor 线程模型的一个关键设计决策：**每个应用程序线程对应一个 Go goroutine**。这种 1:1 的映射利用了 Go runtime 的 goroutine 调度器来管理"内核线程"，避免了自己实现一个完整的调度器。

任务的生命周期遵循以下路径：

1. **创建**：通过 `clone` 或 `fork` 系统调用创建新任务。`Task.Clone()` 方法处理各种 clone flag（`CLONE_VM`、`CLONE_FILES`、`CLONE_THREAD` 等），决定哪些资源需要共享、哪些需要复制。
2. **运行**：任务进入系统调用循环（`Task.run()` → `Task.doSyscall()`）。在每次循环中，任务通过 Platform 切换到应用程序代码执行，当应用程序发出系统调用或触发异常时，控制权返回 Sentry。
3. **阻塞**：任务可能因为等待 I/O、锁、信号等原因而阻塞。gVisor 实现了自己的阻塞机制（`Task.Block()`），它与 Go 的 goroutine 调度协作——当任务阻塞时，对应的 goroutine 也会 park，让出 CPU 给其他 goroutine。
4. **退出**：通过 `exit` 或 `exit_group` 系统调用退出。任务需要清理自己的资源（文件描述符、内存映射等），发送退出信号给父进程，并从 `TaskSet` 中移除自己。

为什么这么设计？使用 goroutine 来驱动任务是一个巧妙的设计。Go runtime 的 M:N 调度器（M 个 goroutine 映射到 N 个 OS 线程）提供了高效的并发管理，而 gVisor 不需要实现自己的调度器——它只需要确保每个任务的 goroutine 在合适的时机被唤醒和休眠即可。这大大简化了代码复杂度。当然，这也意味着 gVisor 的"调度"受制于 Go runtime 的策略，无法实现 Linux 内核那样精细的实时调度（如 FIFO、RR 策略），但对于容器工作负载来说这通常不是问题。

## 3.5 系统调用处理流程

当应用程序执行一个系统调用时，Sentry 的处理流程如下：

1. **拦截**：Platform（ptrace 或 KVM）拦截系统调用，将控制权返回给 Sentry。此时，应用程序的寄存器状态（包括系统调用号和参数）被保存到 `Task` 的 `TaskContext` 中。

2. **分发**：`Task.doSyscall()` 方法（位于 `pkg/sentry/kernel/task_syscall.go`）从寄存器中读取系统调用号，然后在 `SyscallTable` 中查找对应的处理函数。`SyscallTable` 的定义和注册在 `pkg/sentry/kernel/syscalls.go` 中。

3. **执行**：系统调用处理函数被调用。例如，`read` 系统调用会调用 `pkg/sentry/syscalls/linux/sys_read.go` 中的 `Read()` 函数。这个函数会解析用户空间的参数（文件描述符、缓冲区地址、长度），通过 VFS 层执行实际的读操作，然后将结果写回用户空间内存。

4. **返回**：系统调用的返回值被写入 `TaskContext` 中对应的寄存器。然后 Platform 将控制权切换回应用程序代码。

```
应用程序: syscall(SYS_read, fd, buf, count)
    ↓
Platform (ptrace/KVM): 拦截系统调用
    ↓
Task.doSyscall(): 读取 syscall number
    ↓
SyscallTable.Lookup(SYS_read): 找到处理函数
    ↓
sys_read.Read(task, args): 执行读操作
    ↓
VFS → FileDescription.Read(): 实际的文件读取
    ↓
返回结果 → 写入寄存器 → 恢复应用程序执行
```

为什么这么设计？这个流程与 Linux 内核处理系统调用的流程非常相似（entry_64.S → do_syscall_64 → sys_call_table → 具体处理函数），这是有意为之的。保持相似的架构使得 gVisor 开发者可以参考 Linux 内核的实现来编写对应的系统调用处理逻辑，也使得有内核开发经验的工程师能快速上手 gVisor 的代码。

`SyscallTable` 是一个关键的数据结构。对于 amd64 架构，它是一个以系统调用号为索引的数组，每个元素是一个包含处理函数和元数据的结构体。系统调用表在 `pkg/sentry/syscalls/linux/linux64.go` 中通过 `init()` 函数注册。未实现的系统调用会返回 `ENOSYS` 错误。

## 3.6 与 Platform 接口的关系

Sentry 的运行依赖 Platform 接口提供的两个核心能力：**系统调用拦截**和**地址空间管理**。Platform 接口定义在 `pkg/sentry/platform/platform.go` 中：

```go
// pkg/sentry/platform/platform.go
type Platform interface {
    NewAddressSpace(any) (AddressSpace, <-chan struct{}, error)
    NewContext(context.Context) Context
    // ...
}

type Context interface {
    Switch(ctx context.Context, mm MemoryManager, ac *arch.Context64, cpu int32) (*linux.SignalInfo, hostarch.AccessType, error)
    // ...
}
```

`Platform.NewContext()` 创建一个执行上下文，而 `Context.Switch()` 是最核心的方法——它将 CPU 控制权从 Sentry 切换到应用程序代码，并在系统调用或异常发生时将控制权切换回来。这个方法的实现因平台而异（ptrace 使用 `PTRACE_SYSEMU`，KVM 使用 `VMLAUNCH/VMRESUME`），但对 Sentry 来说接口是统一的。

`Platform.NewAddressSpace()` 创建一个地址空间对象，用于管理应用程序的虚拟内存映射。对于 ptrace 平台，这对应一个真实的 Linux 进程地址空间；对于 KVM 平台，这对应一个 EPT（Extended Page Table）管理的地址空间。

为什么这么设计？Platform 接口的抽象使得 Sentry 内核代码完全不需要关心底层的拦截机制。这不仅使得代码更清晰，还使得添加新的平台实现（如未来可能的 hardware enclave 支持）变得可行。同时，这种抽象也方便了测试——理论上可以提供一个 mock Platform 来进行 Sentry 的单元测试。

## 3.7 并发与锁策略

Sentry 作为一个"内核"，必须正确处理并发。多个任务（goroutine）可能同时访问共享资源——文件描述符表、内存映射、信号队列等。gVisor 采用了以下策略来管理并发：

**细粒度锁**：与 Linux 内核类似，gVisor 使用细粒度的互斥锁（`sync.Mutex`）而非全局大锁。每个共享数据结构都有自己的锁。例如，`FDTable` 有自己的读写锁，`MemoryManager` 有自己的映射锁。

**锁顺序**：为避免死锁，gVisor 定义了全局的锁获取顺序。这个顺序在 `pkg/sentry/kernel/` 的文档注释中有说明。静态分析工具（`// +checklocks` 注解和 `go_stateify` 中的检查）在编译时验证锁的正确使用。

**引用计数**：许多内核对象（如 `FileDescription`、`Dentry`、`MemoryManager`）使用引用计数来管理生命周期。当引用计数降为零时，对象被释放。gVisor 在 `pkg/refs/` 中实现了带有泄漏检测功能的引用计数机制，开发阶段可以开启泄漏检测来发现资源泄漏。

为什么这么设计？细粒度锁在实现上更复杂，但它是高并发场景下性能的关键。考虑一个运行数百个 goroutine 的 web 服务器——如果所有系统调用都需要获取同一把大锁，Sentry 的吞吐量将严重受限。引用计数则是内核编程中管理共享对象生命周期的经典方法，gVisor 在此基础上增加了泄漏检测，体现了"用户空间内核"在可调试性上的优势。

## 本章小结

本章深入分析了 Sentry 的核心架构。`Kernel` 结构体（`pkg/sentry/kernel/kernel.go`）集中管理所有内核状态，通过 `Loader`（`runsc/boot/loader.go`）完成初始化，经由 `Kernel.Start()` 启动运行。每个应用程序线程对应一个 `Task` 结构体和一个 Go goroutine，系统调用通过 `SyscallTable` 分发到具体的处理函数。Sentry 通过 Platform 接口（`pkg/sentry/platform/platform.go`）获得系统调用拦截和地址空间管理能力，这层抽象使得内核代码与底层平台解耦。并发管理采用细粒度锁加引用计数的策略，并辅以静态分析工具进行正确性验证。理解了这些核心机制，我们就为下一章深入研究系统调用拦截的具体实现打下了基础。
