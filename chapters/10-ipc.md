# 第 10 章 IPC 机制

> "进程间通信是将独立的程序组合成复杂系统的粘合剂。没有 IPC，每个进程都是一座孤岛。"
> —— W. Richard Stevens,《UNIX Network Programming, Volume 2: Interprocess Communications》

进程间通信（IPC）是 Unix 系统的基础设施。从最简单的管道到复杂的共享内存和信号量，IPC 机制使得进程能够协作完成任务。在 gVisor 中，所有 IPC 机制都必须在 Sentry 内部实现，不能依赖宿主内核的 IPC 功能——这是安全隔离的基本要求。本章将逐一分析 gVisor 中管道、System V IPC、POSIX 消息队列、Unix 域套接字以及各种事件通知机制的实现。

## 10.1 管道（Pipe）

管道是 Unix 中最古老也最常用的 IPC 机制。gVisor 的管道实现位于 `pkg/sentry/kernel/pipe/` 目录中。

### 核心数据结构

`Pipe` 结构体（`pkg/sentry/kernel/pipe/pipe.go`）是管道的核心。它包含：

- **环形缓冲区**：管道使用一个内部缓冲区存储数据。默认大小为 65536 字节（与 Linux 一致），可通过 `fcntl(F_SETPIPE_SZ)` 调整。
- **读写锁**：保护并发访问。
- **等待队列**：当缓冲区满（写端阻塞）或空（读端阻塞）时，使用 waiter 机制让 goroutine 休眠。
- **读写端引用计数**：分别跟踪读端和写端的打开数量，当所有写端关闭时读端读到 EOF，当所有读端关闭时写端收到 `SIGPIPE`。

管道的读写操作在 `pkg/sentry/kernel/pipe/vfs.go` 中通过 VFS2 的 `FileDescription` 接口暴露。`VFSPipeFD` 结构体分别为读端和写端实现了不同的行为——读端不支持 `Write`，写端不支持 `Read`。

### 命名管道（FIFO）

命名管道通过 `mkfifo` 或 `mknod` 创建，在文件系统中有对应的路径名。gVisor 中的命名管道复用了与匿名管道相同的 `Pipe` 实现，只是创建方式不同——命名管道通过文件系统的 `MknodAt` 操作创建，并在文件系统中注册一个 inode。

### 为什么这么设计

gVisor 的管道实现遵循了 Linux 的语义，包括原子写入保证（小于 `PIPE_BUF` 即 4096 字节的写入是原子的）和 `O_NONBLOCK` 行为。使用内部缓冲区而非宿主内核的管道，确保了数据始终在 Sentry 进程内存中，不会泄露到沙箱外部。这也意味着管道的性能受限于 Sentry 的内存带宽和 Go 的 goroutine 调度，但对于大多数应用场景来说是足够的。

## 10.2 System V 共享内存

System V 共享内存允许多个进程映射同一块物理内存到各自的地址空间，是性能最高的 IPC 机制之一。gVisor 的实现位于 `pkg/sentry/kernel/shm/` 目录中。

核心结构体 `Shm`（`pkg/sentry/kernel/shm/shm.go`）代表一个共享内存段，关键字段包括：

- **mfp**（`pgalloc.MemoryFile` 引用）：共享内存的实际后端存储。gVisor 使用 `MemoryFile` 来分配和管理内存页面。
- **size**：共享内存段的大小。
- **key**：System V IPC key，用于 `shmget` 查找。
- **perms**：访问权限和所有者信息。
- **attach 计数**：当前有多少进程 attach 了该共享内存段。

系统调用的实现：

- **`shmget`**：创建或查找共享内存段。实现在 `pkg/sentry/syscalls/linux/sys_shm.go` 中。
- **`shmat`**：将共享内存段映射到调用进程的地址空间。这通过 MemoryManager 的 `MMap` 方法完成，共享内存段作为 `Mappable` 被映射。
- **`shmdt`**：解除映射。
- **`shmctl`**：控制操作，如 `IPC_STAT`、`IPC_RMID` 等。

### 为什么这么设计

共享内存的实现需要特别注意：多个 Task 的 MemoryManager 映射的是同一块 `MemoryFile` 区域。这意味着一个 Task 对共享内存的写入立即对其他 attach 了相同段的 Task 可见，无需任何额外的同步。gVisor 通过让 `Shm` 实现 `Mappable` 接口，复用了 MemoryManager 现有的内存映射基础设施，避免了为共享内存设计独立的映射路径。

## 10.3 System V 信号量

System V 信号量提供了进程间同步的原语。gVisor 的实现位于 `pkg/sentry/kernel/semaphore/` 目录中。

`SemaphoreSet`（`pkg/sentry/kernel/semaphore/semaphore.go`）代表一组信号量（一个 `semget` 调用创建的信号量集合）。每个 SemaphoreSet 包含一个或多个 `sem` 结构体，每个 `sem` 维护一个整数值和一个等待者队列。

关键系统调用：

- **`semget`**：创建或查找信号量集合。
- **`semop`**：对信号量执行操作（P/V 操作的泛化）。这是最复杂的部分——`semop` 可以在一次调用中对多个信号量执行原子操作，任何一个操作无法满足时整个调用都需要阻塞。
- **`semctl`**：控制操作，如获取/设置信号量值、删除信号量集合。

`semop` 的实现需要处理以下复杂性：

1. **原子性**：一组操作要么全部完成，要么全部不做。实现中，先检查所有操作是否可以满足，如果可以则全部执行。
2. **阻塞语义**：如果不能满足，将调用者加入等待队列。每当信号量值变化时，唤醒等待者重新检查。
3. **`SEM_UNDO`**：如果设置了此 flag，进程退出时自动撤销其信号量操作。这需要跟踪每个进程对每个信号量的累计调整值。

### 为什么这么设计

System V 信号量的语义非常复杂，特别是多信号量原子操作和 `SEM_UNDO` 机制。gVisor 的实现选择了忠实于 Linux 语义而非简化，因为许多遗留应用（特别是数据库系统如 PostgreSQL）依赖 System V 信号量的精确行为。`SEM_UNDO` 的实现是通过在 Task 退出路径中检查并应用撤销操作来完成的。

## 10.4 POSIX 消息队列

POSIX 消息队列提供了比 System V 消息队列更现代的消息传递接口。gVisor 的实现位于 `pkg/sentry/kernel/mq/` 目录中。

POSIX 消息队列的关键特性：

- **优先级**：每条消息有一个优先级，接收时按优先级从高到低排序。
- **通知机制**：支持 `mq_notify`，当消息到达空队列时通过信号或线程通知。
- **文件系统接口**：POSIX 消息队列可以挂载为 `mqueue` 文件系统（`pkg/sentry/fsimpl/mqfs/`），通过 `mq_open` 返回文件描述符。

消息队列的核心结构体维护了一个按优先级排序的消息链表，以及读写等待队列。`mq_send` 将消息插入到按优先级正确位置，`mq_receive` 取出最高优先级的消息。

## 10.5 Unix 域套接字

Unix 域套接字（AF_UNIX）是功能最丰富的本地 IPC 机制。gVisor 的实现位于 `pkg/sentry/socket/unix/` 目录中，传输层在 `pkg/sentry/socket/unix/transport/` 中。

Unix 域套接字支持三种类型：

- **SOCK_STREAM**：面向连接的字节流，类似 TCP。
- **SOCK_DGRAM**：无连接的数据报，类似 UDP。
- **SOCK_SEQPACKET**：面向连接的消息边界保留流。

核心实现结构：

**连接管理**：`SOCK_STREAM` 类型的 socket 使用 `connectionedEndpoint`（`pkg/sentry/socket/unix/transport/connectioned.go`）。监听端维护一个 accept 队列，`connect` 操作将客户端加入队列。

**数据传输**：Unix 域套接字的数据传输通过内存队列实现。每个连接有两个队列（双向通信），数据以 `Message` 结构体的形式在队列中传递。

**辅助数据**（ancillary data）：这是 Unix 域套接字最独特的功能之一。通过 `SCM_RIGHTS`，进程可以将文件描述符发送给另一个进程；通过 `SCM_CREDENTIALS`，可以传递进程身份信息。gVisor 完整实现了这些机制：

- **`SCM_RIGHTS`**：发送端将 FileDescription 的引用放入消息中，接收端从消息中提取并安装到自己的 FDTable。
- **`SCM_CREDENTIALS`**：将发送进程的 PID、UID、GID 信息附加到消息中。

**命名与绑定**：Unix 域套接字可以绑定到文件系统路径或抽象地址。路径绑定通过在文件系统中创建一个 socket 文件实现，抽象地址绑定使用 Sentry 内部的注册表（`AbstractSocketNamespace`，定义在 `pkg/sentry/socket/unix/transport/unix.go` 中）。

### 为什么这么设计

Unix 域套接字的 `SCM_RIGHTS` 实现特别值得关注。在 Linux 内核中，文件描述符传递通过在内核中增加文件引用计数来实现。gVisor 采用了完全相同的策略——传递的是 `FileDescription` 的引用而非拷贝。这确保了传递后的文件描述符与原始的共享同一个底层状态（如文件偏移量），与 Linux 行为一致。

## 10.6 eventfd

eventfd 是一个轻量级的事件通知机制，实现在 `pkg/sentry/vfs/eventfd/` 中。它的核心是一个 64 位计数器：

- **`write`**：将写入的值加到计数器上。
- **`read`**：读取计数器当前值并将其重置为零（普通模式）或减一（`EFD_SEMAPHORE` 模式）。
- **`poll`**：当计数器非零时返回可读。

eventfd 常用于用户态事件循环（如 `epoll` 配合使用）和进程间的简单通知场景。gVisor 的实现非常直接——一个带锁的计数器加上 waiter 机制。

## 10.7 signalfd

signalfd 将信号投递转化为文件描述符的可读事件，实现在 `pkg/sentry/kernel/signalfd/` 中。这使得信号可以通过 `read`、`poll`/`epoll` 等文件 I/O 接口来处理，避免了传统信号处理函数的异步复杂性。

signalfd 的工作原理：

1. 创建时指定一个信号掩码，表示哪些信号应该通过此 fd 投递。
2. 被掩码覆盖的信号不再触发默认行为或信号处理函数，而是排队等待 `read`。
3. `read` 返回 `signalfd_siginfo` 结构体，包含信号的详细信息。
4. `poll` 在有待处理信号时返回可读。

### 为什么这么设计

eventfd 和 signalfd 虽然功能简单，但它们是现代 Linux 事件驱动编程的基石。许多高性能服务器（如 Nginx、Redis）使用 epoll + eventfd/signalfd 的组合来实现事件循环。gVisor 必须完整支持这些机制才能运行这类应用。

## 10.8 timerfd

timerfd 将定时器事件转化为文件描述符事件，实现在 `pkg/sentry/vfs/timerfd/` 中。与 eventfd 类似，它允许通过 `read` 和 `poll` 来等待定时器到期。

timerfd 支持两种时钟源：

- `CLOCK_REALTIME`：墙上时钟，可能被系统时间调整影响。
- `CLOCK_MONOTONIC`：单调递增时钟，不受时间调整影响。

定时器到期时，内部计数器递增。`read` 返回自上次读取以来的到期次数并重置计数器。

## 10.9 IPC 的安全边界

gVisor 的 IPC 实现有一个关键的安全特性：所有 IPC 机制都在 Sentry 进程内部运行，不涉及宿主内核的 IPC 子系统。

这意味着：

1. **管道数据**不会通过宿主内核的管道缓冲区，而是存储在 Sentry 的堆内存中。
2. **共享内存**使用 `MemoryFile` 分配，不使用宿主的 `shmget`/`shmat`。
3. **信号量**的等待和唤醒通过 Go 的 goroutine 同步原语实现，不使用宿主的 `futex` 或 System V 信号量。
4. **Unix 域套接字**的数据在 Sentry 内部的队列中传递，不经过宿主的 socket 缓冲区。

这种设计确保了沙箱内进程的 IPC 活动完全对宿主内核不可见，即使 Sentry 存在漏洞，攻击者也无法通过 IPC 机制直接攻击宿主内核的 IPC 子系统。

### 为什么这么设计

将 IPC 完全限制在 Sentry 内部是 gVisor 安全模型的一致性体现。如果允许某些 IPC 机制透传到宿主内核（例如直接使用宿主的 pipe 或共享内存），就会在安全边界上打开缺口。攻击者可能利用 IPC 系统调用中的内核漏洞逃逸沙箱。gVisor 宁愿承受在用户态实现这些机制的性能开销，也不愿妥协安全边界的完整性。

同时，所有 IPC 在 Sentry 内部实现还带来了一个附加好处：IPC 资源的生命周期与 Sentry 进程绑定。当 gVisor 沙箱销毁时，所有 IPC 资源自动释放，不会在宿主系统上留下残留的 IPC 对象。这消除了传统 System V IPC 的一个常见运维痛点——泄露的共享内存段和信号量需要手动清理。

## 本章小结

本章详细分析了 gVisor 中的各种 IPC 机制。管道作为最基本的 IPC 形式，通过内部环形缓冲区实现了完整的读写语义。System V 共享内存借助 `MemoryFile` 和 `Mappable` 接口复用了内存管理基础设施。System V 信号量实现了复杂的多信号量原子操作和 `SEM_UNDO` 语义。Unix 域套接字支持完整的 `SCM_RIGHTS` 文件描述符传递。eventfd、signalfd、timerfd 等轻量级通知机制确保了现代事件驱动应用的兼容性。所有 IPC 机制在 Sentry 内部实现，维护了 gVisor 的安全边界完整性。这些实现共同展示了 gVisor 在安全隔离和 Linux 兼容性之间的精心平衡——每一种 IPC 机制都完整地模拟了 Linux 语义，同时确保数据和控制流永远不会穿越 Sentry 的安全边界。
