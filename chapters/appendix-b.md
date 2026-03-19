# 附录B 系统调用兼容性速查

> "Compatibility means deliberately repeating other people's mistakes."
> —— David Wheeler

系统调用兼容性是决定应用程序能否在 gVisor 上正常运行的关键因素。gVisor 的 Sentry 在用户态重新实现了 Linux 系统调用接口，但并非所有系统调用都已完整实现。本附录按功能类别列出主要系统调用的支持状态，帮助读者快速评估特定工作负载与 gVisor 的兼容性。

系统调用的实现入口位于 `pkg/sentry/syscalls/linux/` 目录下，每个系统调用对应一个或一组 Go 函数。系统调用分发表定义在 `pkg/sentry/syscalls/linux/linux64.go`（amd64）和 `pkg/sentry/syscalls/linux/linux_arm64.go`（arm64）中。

**支持状态说明**：
- **完整支持**：该系统调用的所有主要功能均已实现，行为与 Linux 一致。
- **部分支持**：核心功能已实现，但某些标志位、选项或边界情况可能未完全覆盖。
- **未支持**：该系统调用未实现，调用时返回 ENOSYS。

## B.1 进程管理类

| 系统调用 | 支持状态 | 备注 |
|---------|---------|------|
| `fork` | 完整支持 | 通过 `clone` 实现 |
| `vfork` | 完整支持 | 通过 `clone` 实现 |
| `clone` | 完整支持 | 支持 `CLONE_NEWNS` 等常用标志 |
| `clone3` | 部分支持 | 基础功能可用 |
| `execve` | 完整支持 | |
| `execveat` | 完整支持 | |
| `exit` | 完整支持 | |
| `exit_group` | 完整支持 | |
| `wait4` | 完整支持 | |
| `waitid` | 完整支持 | |
| `getpid` / `getppid` | 完整支持 | |
| `gettid` | 完整支持 | |
| `setpgid` / `getpgid` | 完整支持 | |
| `setsid` / `getsid` | 完整支持 | |
| `kill` | 完整支持 | |
| `tgkill` / `tkill` | 完整支持 | |
| `rt_sigaction` | 完整支持 | |
| `rt_sigprocmask` | 完整支持 | |
| `rt_sigreturn` | 完整支持 | |
| `rt_sigpending` | 完整支持 | |
| `rt_sigsuspend` | 完整支持 | |
| `rt_sigtimedwait` | 完整支持 | |
| `signalfd` / `signalfd4` | 完整支持 | |
| `prctl` | 部分支持 | 常用选项如 `PR_SET_NAME`、`PR_SET_PDEATHSIG` 等已支持，部分选项未实现 |
| `arch_prctl` | 部分支持 | 支持 `ARCH_SET_FS`、`ARCH_GET_FS` 等 |
| `set_tid_address` | 完整支持 | |
| `unshare` | 部分支持 | 支持部分 namespace 类型 |
| `capget` / `capset` | 完整支持 | |
| `setuid` / `getuid` 等 | 完整支持 | 包括 euid、gid、egid 等变体 |
| `seccomp` | 部分支持 | 支持 `SECCOMP_SET_MODE_FILTER` |
| `ptrace` | 部分支持 | 基本的跟踪功能可用，部分请求未实现 |

## B.2 内存管理类

| 系统调用 | 支持状态 | 备注 |
|---------|---------|------|
| `mmap` | 完整支持 | 支持匿名映射和文件映射 |
| `munmap` | 完整支持 | |
| `mprotect` | 完整支持 | |
| `mremap` | 完整支持 | |
| `madvise` | 部分支持 | 支持 `MADV_DONTNEED` 等常用选项，`MADV_FREE` 部分支持 |
| `mlock` / `munlock` | 部分支持 | 接受调用但可能不完全生效 |
| `mlockall` / `munlockall` | 部分支持 | |
| `brk` | 完整支持 | |
| `msync` | 完整支持 | |
| `mincore` | 完整支持 | |
| `memfd_create` | 完整支持 | |
| `userfaultfd` | 未支持 | |
| `process_vm_readv` | 未支持 | |
| `process_vm_writev` | 未支持 | |
| `mbind` | 部分支持 | NUMA 策略接受但不完全生效 |
| `set_mempolicy` | 部分支持 | |
| `get_mempolicy` | 部分支持 | |

## B.3 文件与文件系统类

| 系统调用 | 支持状态 | 备注 |
|---------|---------|------|
| `open` / `openat` | 完整支持 | |
| `openat2` | 完整支持 | |
| `close` | 完整支持 | |
| `read` / `pread64` | 完整支持 | |
| `write` / `pwrite64` | 完整支持 | |
| `readv` / `writev` | 完整支持 | |
| `preadv` / `pwritev` | 完整支持 | |
| `preadv2` / `pwritev2` | 完整支持 | |
| `lseek` | 完整支持 | |
| `stat` / `fstat` / `lstat` | 完整支持 | |
| `fstatat` / `newfstatat` | 完整支持 | |
| `statx` | 完整支持 | |
| `access` / `faccessat` | 完整支持 | |
| `dup` / `dup2` / `dup3` | 完整支持 | |
| `fcntl` | 部分支持 | 大部分命令已支持，部分租约（lease）功能未实现 |
| `ioctl` | 部分支持 | 支持终端相关 ioctl 和部分设备 ioctl |
| `flock` | 完整支持 | |
| `mkdir` / `mkdirat` | 完整支持 | |
| `rmdir` | 完整支持 | |
| `unlink` / `unlinkat` | 完整支持 | |
| `rename` / `renameat` / `renameat2` | 完整支持 | |
| `link` / `linkat` | 完整支持 | |
| `symlink` / `symlinkat` | 完整支持 | |
| `readlink` / `readlinkat` | 完整支持 | |
| `chmod` / `fchmod` / `fchmodat` | 完整支持 | |
| `chown` / `fchown` / `fchownat` | 完整支持 | |
| `truncate` / `ftruncate` | 完整支持 | |
| `getdents64` | 完整支持 | |
| `pipe` / `pipe2` | 完整支持 | |
| `inotify_init` / `inotify_init1` | 完整支持 | |
| `inotify_add_watch` | 部分支持 | 部分事件类型可能未覆盖 |
| `inotify_rm_watch` | 完整支持 | |
| `fanotify_init` | 未支持 | |
| `fanotify_mark` | 未支持 | |
| `epoll_create` / `epoll_create1` | 完整支持 | |
| `epoll_ctl` | 完整支持 | |
| `epoll_wait` / `epoll_pwait` | 完整支持 | |
| `select` / `pselect6` | 完整支持 | |
| `poll` / `ppoll` | 完整支持 | |
| `eventfd` / `eventfd2` | 完整支持 | |
| `timerfd_create` | 完整支持 | |
| `timerfd_settime` | 完整支持 | |
| `timerfd_gettime` | 完整支持 | |
| `mount` | 部分支持 | 支持部分文件系统类型 |
| `umount2` | 部分支持 | |
| `pivot_root` | 完整支持 | |
| `chroot` | 完整支持 | |
| `sync` / `fsync` / `fdatasync` | 完整支持 | |
| `sendfile` | 完整支持 | |
| `splice` | 部分支持 | 基本功能可用 |
| `tee` | 部分支持 | |
| `copy_file_range` | 完整支持 | |
| `io_uring_setup` | 未支持 | |
| `io_uring_enter` | 未支持 | |
| `io_uring_register` | 未支持 | |
| `io_submit` / `io_getevents` | 部分支持 | 传统 AIO 部分支持 |
| `xattr` 系列 | 部分支持 | `fsetxattr`、`fgetxattr` 等基础功能可用 |

## B.4 网络类

| 系统调用 | 支持状态 | 备注 |
|---------|---------|------|
| `socket` | 完整支持 | 支持 AF_INET、AF_INET6、AF_UNIX、AF_NETLINK 等 |
| `bind` | 完整支持 | |
| `listen` | 完整支持 | |
| `accept` / `accept4` | 完整支持 | |
| `connect` | 完整支持 | |
| `sendto` / `sendmsg` / `sendmmsg` | 完整支持 | |
| `recvfrom` / `recvmsg` / `recvmmsg` | 完整支持 | |
| `shutdown` | 完整支持 | |
| `getsockname` | 完整支持 | |
| `getpeername` | 完整支持 | |
| `setsockopt` | 部分支持 | 常用选项已支持，部分高级选项未实现 |
| `getsockopt` | 部分支持 | |
| `socketpair` | 完整支持 | |

## B.5 IPC 类

| 系统调用 | 支持状态 | 备注 |
|---------|---------|------|
| `shmget` | 完整支持 | System V 共享内存 |
| `shmat` / `shmdt` | 完整支持 | |
| `shmctl` | 完整支持 | |
| `semget` | 完整支持 | System V 信号量 |
| `semop` / `semtimedop` | 完整支持 | |
| `semctl` | 完整支持 | |
| `msgget` | 完整支持 | System V 消息队列 |
| `msgsnd` / `msgrcv` | 完整支持 | |
| `msgctl` | 完整支持 | |
| `futex` | 完整支持 | 支持 `FUTEX_WAIT`、`FUTEX_WAKE` 等核心操作 |
| `mq_open` | 未支持 | POSIX 消息队列 |
| `mq_send` / `mq_receive` | 未支持 | |

## B.6 时间与定时器类

| 系统调用 | 支持状态 | 备注 |
|---------|---------|------|
| `clock_gettime` | 完整支持 | 支持 CLOCK_REALTIME、CLOCK_MONOTONIC 等 |
| `clock_settime` | 未支持 | 不允许容器修改时钟 |
| `clock_getres` | 完整支持 | |
| `clock_nanosleep` | 完整支持 | |
| `gettimeofday` | 完整支持 | |
| `nanosleep` | 完整支持 | |
| `timer_create` | 完整支持 | |
| `timer_settime` / `timer_gettime` | 完整支持 | |
| `timer_delete` | 完整支持 | |
| `alarm` | 完整支持 | |
| `setitimer` / `getitimer` | 完整支持 | |

## B.7 常见兼容性问题汇总

以下是在生产环境中最常遇到的兼容性问题：

1. **`io_uring` 不可用**：使用 io_uring 的高性能应用（如某些数据库和 Web 服务器的新版本）无法在 gVisor 上运行。需要确认应用程序有 epoll/select 的回退机制。

2. **`/proc` 和 `/sys` 条目不完整**：某些应用程序读取 `/proc/cpuinfo`、`/proc/meminfo`、`/sys/devices` 等路径获取系统信息。gVisor 实现了常用条目但并非全部。应用程序应能优雅处理这些文件缺失或内容格式差异的情况。

3. **`ioctl` 支持有限**：对于非标准设备的 ioctl 操作，gVisor 通常不支持。涉及 GPU、特殊硬件设备的应用程序可能遇到问题。

4. **`ptrace` 功能受限**：依赖 ptrace 进行调试或沙箱化的应用程序（如某些调试器、strace 本身）可能无法在 gVisor 中正常工作。

5. **POSIX 消息队列不可用**：使用 `mq_open` 等 POSIX 消息队列 API 的应用程序需要切换到其他 IPC 机制。

6. **网络 socket 选项**：某些高级的 `setsockopt`/`getsockopt` 选项（如 `TCP_FASTOPEN`、`SO_ATTACH_BPF`）可能未实现。

> **注意**：本附录基于 gVisor 某一时间点的状态编写。gVisor 项目持续改进系统调用兼容性，建议查阅最新的官方兼容性文档（gvisor.dev/docs/user_guide/compatibility/）获取最准确的信息。系统调用实现代码位于 `pkg/sentry/syscalls/linux/` 目录，可直接查看源码确认支持状态。

## 附录小结

本附录按功能类别列出了 gVisor 对主要 Linux 系统调用的支持状态。总体而言，gVisor 对进程管理、基础文件操作、网络通信和 System V IPC 提供了较为完整的支持；内存管理、高级文件系统操作和部分 socket 选项处于部分支持状态；`io_uring`、`userfaultfd` 和 POSIX 消息队列等较新或较少使用的接口尚未支持。在将工作负载迁移到 gVisor 之前，建议对照本表进行初步评估，并通过实际测试验证兼容性。
