# 第15章 ptrace 平台后端

> "Portability is the ability to run the same program on different machines. Compatibility is the ability to run different programs on the same machine." —— Jim Waldo

如果说 KVM 平台代表了 gVisor 对性能的极致追求，那么 ptrace 平台则体现了对兼容性和可移植性的重视。ptrace 平台不依赖任何硬件虚拟化特性，仅使用 Linux 内核提供的 `ptrace` 系统调用来拦截和处理应用程序的系统调用。这使得它可以在几乎任何 Linux 环境中运行，包括不支持嵌套虚拟化的虚拟机、容器内部，甚至某些没有 KVM 支持的 ARM 设备。

## 15.1 ptrace 系统调用基础

`ptrace`（process trace）是 Linux 内核提供的一个强大的进程调试接口。调试器（如 GDB）正是通过 ptrace 来实现断点、单步执行和内存检查等功能。ptrace 允许一个进程（tracer）控制另一个进程（tracee）的执行，包括：

- 拦截 tracee 的系统调用
- 读取和修改 tracee 的寄存器状态
- 读取和修改 tracee 的内存
- 控制 tracee 的执行（继续、单步、终止）

在 gVisor 的 ptrace 平台中，Sentry 作为 tracer，而运行应用代码的 stub 进程作为 tracee。

### PTRACE_SYSEMU 模式

gVisor 使用了一个特殊的 ptrace 模式：`PTRACE_SYSEMU`。这个模式最初是为 User-Mode Linux（UML）开发的，它的行为与 `PTRACE_SYSCALL` 不同：

- `PTRACE_SYSCALL`：在系统调用的进入和退出时各停一次，系统调用实际会被执行。
- `PTRACE_SYSEMU`：仅在系统调用进入时停止，系统调用 **不会** 被执行。tracer 需要自行模拟系统调用的效果。

```
PTRACE_SYSCALL 模式:
应用代码 --> 系统调用入口 (stop) --> 内核执行系统调用 --> 系统调用出口 (stop) --> 应用代码

PTRACE_SYSEMU 模式:
应用代码 --> 系统调用入口 (stop) --> [tracer 处理，内核不执行] --> 应用代码
```

为什么这么设计？`PTRACE_SYSEMU` 对于 gVisor 的安全模型至关重要。使用 `PTRACE_SYSCALL` 时，系统调用仍然会到达宿主内核执行，这正是 gVisor 要避免的。`PTRACE_SYSEMU` 确保应用程序的系统调用永远不会被宿主内核执行——它们在到达内核之前就被拦截，由 Sentry 在用户空间完全处理。

## 15.2 stub 进程模型

ptrace 平台的核心是 stub 进程模型。gVisor 创建一组轻量级的 "stub" 进程来作为应用代码的执行容器。这些 stub 进程的实现位于 `pkg/sentry/platform/ptrace/` 目录下。

### 15.2.1 stub 进程的创建

当 ptrace 平台初始化时，它通过 `clone` 系统调用创建 stub 进程。这些进程的内存空间会被设置为应用程序所需的布局，然后通过 ptrace attach 将它们置于 Sentry 的控制之下。

```go
// pkg/sentry/platform/ptrace/subprocess.go (示意)
type subprocess struct {
    pid       int32             // stub 进程的 PID
    faultFD   int32             // 用于内存映射的文件描述符
    contexts  map[*context]struct{}  // 关联的执行上下文
    mu        sync.Mutex
}
```

stub 进程本身不执行任何有意义的代码——它们只是 "空壳"。真正的逻辑由 Sentry 通过 ptrace 接口注入。stub 进程在创建后立即停止（通过 `SIGSTOP` 或 ptrace attach），等待 Sentry 的指令。

### 15.2.2 线程与 stub 的映射

每个需要执行应用代码的 Sentry goroutine 都需要一个对应的 stub 线程（通过 `clone` 在 stub 进程中创建的线程）。Sentry 维护了 goroutine 到 stub 线程的映射关系。

当一个新的应用线程需要创建时：
1. Sentry 在 stub 进程中 `clone` 一个新线程。
2. 新线程立即被 ptrace 拦截并停止。
3. Sentry 记录该线程的 TID 并设置初始寄存器状态。
4. 当应用线程需要执行时，Sentry 通过 `PTRACE_SYSEMU` 恢复对应的 stub 线程。

为什么这么设计？stub 进程模型的设计动机是在不使用硬件虚拟化的情况下实现系统调用拦截。ptrace 要求 tracer 和 tracee 是不同的进程，因此 Sentry 不能直接 ptrace 自己的线程。stub 进程提供了一个独立的执行环境，其中的代码在 Sentry 的完全控制下运行。

## 15.3 系统调用拦截流程

ptrace 平台的系统调用拦截流程比 KVM 平台更为间接，但逻辑上更简单：

```
1. Sentry 通过 PTRACE_SYSEMU 恢复 stub 线程
2. stub 线程执行应用代码
3. 应用代码执行 syscall 指令
4. 内核拦截系统调用，不执行，通知 Sentry (waitpid)
5. Sentry 通过 PTRACE_GETREGS 读取寄存器（获取系统调用号和参数）
6. Sentry 在用户空间处理系统调用
7. Sentry 通过 PTRACE_SETREGS 写入返回值
8. Sentry 通过 PTRACE_SYSEMU 恢复 stub 线程
9. 应用代码从系统调用返回，继续执行
```

```go
// pkg/sentry/platform/ptrace/subprocess.go (示意)
func (s *subprocess) switchToApp(c *context) {
    for {
        // 恢复 stub 线程执行
        ptrace(PTRACE_SYSEMU, s.tid, 0, 0)

        // 等待 stub 线程停止
        waitpid(s.tid, &status, 0)

        // 检查停止原因
        if isSyscallStop(status) {
            // 读取寄存器
            ptrace(PTRACE_GETREGS, s.tid, 0, &regs)
            // 返回 Sentry 处理系统调用
            return
        }
    }
}
```

这个流程中涉及多次宿主系统调用（`ptrace`、`waitpid`），每次都需要用户空间到内核空间的切换。这就是 ptrace 平台性能开销的主要来源。

为什么这么设计？这种流程虽然有较高的性能开销，但实现简单且可靠。ptrace 接口经过数十年的使用和测试，其行为是充分理解和文档化的。相比 KVM 平台复杂的 ring0 代码和 bluepill 机制，ptrace 平台的正确性更容易验证。

## 15.4 通过 /proc/pid/mem 进行内存访问

ptrace 平台的一个关键操作是在 Sentry 和 stub 进程之间传递数据。当系统调用需要读取或写入应用程序的内存时（例如 `read` 需要将数据写入用户空间的缓冲区），Sentry 需要访问 stub 进程的内存空间。

gVisor 使用 `/proc/[pid]/mem` 文件来实现跨进程的内存访问。这比 `PTRACE_PEEKDATA` / `PTRACE_POKEDATA` 效率高得多，因为后者每次只能读写一个字（8 字节），而 `/proc/pid/mem` 可以通过 `pread` / `pwrite` 一次传输大量数据。

```go
// pkg/sentry/platform/ptrace/subprocess.go (示意)
func (s *subprocess) accessMem(addr uintptr, buf []byte, write bool) (int, error) {
    if write {
        return unix.Pwrite(s.memFD, buf, int64(addr))
    }
    return unix.Pread(s.memFD, buf, int64(addr))
}
```

`memFD` 是在 stub 进程创建时打开的 `/proc/[pid]/mem` 文件描述符。通过 `pread` 和 `pwrite` 系统调用，Sentry 可以在指定偏移量处读取或写入 stub 进程的虚拟地址空间。

为什么这么设计？`/proc/pid/mem` 提供了高效的批量内存访问能力。对于需要传输大量数据的系统调用（如 `read` 读取文件内容到用户缓冲区），使用 `PTRACE_PEEKDATA` 逐字读取会产生 N/8 次 ptrace 调用的开销，而 `/proc/pid/mem` 只需要一次 `pwrite` 调用。这对于 I/O 密集型工作负载的性能至关重要。

## 15.5 地址空间管理

ptrace 平台使用 stub 进程的实际地址空间来承载应用程序的内存。当应用程序执行 `mmap` 时，Sentry 需要在 stub 进程中执行相应的内存映射操作。

这通过在 stub 进程中注入系统调用来实现。Sentry 将 `mmap` 的参数写入 stub 线程的寄存器中，然后让 stub 线程执行 `mmap` 系统调用（此时使用 `PTRACE_SYSCALL` 而非 `PTRACE_SYSEMU`，因为这是需要真正执行的操作）。

```go
// 在 stub 进程中注入 mmap 系统调用 (示意)
func (s *subprocess) mmap(addr, length uintptr, prot, flags int, fd int, offset uintptr) (uintptr, error) {
    // 设置寄存器为 mmap 的参数
    regs := syscall.PtraceRegs{
        Rax: uint64(syscall.SYS_MMAP),
        Rdi: uint64(addr),
        Rsi: uint64(length),
        Rdx: uint64(prot),
        R10: uint64(flags),
        R8:  uint64(fd),
        R9:  uint64(offset),
    }
    // 注入并执行系统调用
    return s.syscall(&regs)
}
```

这种系统调用注入技术使得 Sentry 可以精确控制 stub 进程的地址空间布局，同时确保所有内存操作都经过 Sentry 的审查和授权。

为什么这么设计？直接使用 stub 进程的地址空间（而非在 Sentry 中维护独立的地址空间映射）简化了内存管理的实现。应用代码在 stub 进程中直接执行，使用的是 stub 进程的页表，因此只需确保 stub 进程的地址空间正确即可。这避免了 KVM 平台中复杂的双层地址映射。

## 15.6 上下文切换的开销分析

ptrace 平台的主要性能瓶颈在于上下文切换的开销。让我们详细分析一次完整的系统调用拦截涉及的宿主系统调用：

| 步骤 | 宿主系统调用 | 说明 |
|------|-------------|------|
| 1 | `ptrace(PTRACE_SYSEMU, ...)` | 恢复 stub 线程 |
| 2 | `waitpid(...)` | 等待 stub 线程停止 |
| 3 | `ptrace(PTRACE_GETREGS, ...)` | 读取寄存器 |
| 4 | （Sentry 处理系统调用） | 可能涉及更多系统调用 |
| 5 | `ptrace(PTRACE_SETREGS, ...)` | 写入返回值 |
| 6 | `ptrace(PTRACE_SYSEMU, ...)` | 恢复 stub 线程 |

仅上下文切换本身就需要至少 4-5 次宿主系统调用。每次宿主系统调用涉及用户态到内核态的切换（约 100-200 纳秒），加上 ptrace 特有的进程间通信开销，总延迟约为 10-20 微秒。

相比之下，KVM 平台的 VM exit/entry 在硬件上只需约 1-2 微秒，且不需要多次宿主系统调用。

对于系统调用密集型的工作负载，这种差异会显著累积。例如，一个每秒执行 100,000 次系统调用的应用程序，在 ptrace 平台上的额外延迟约为 1-2 秒，而在 KVM 平台上仅为 0.1-0.2 秒。

为什么这么设计？ptrace 的性能开销是其使用通用内核接口（而非硬件特性）的固有代价。gVisor 团队并非不知道这种开销，而是为了获得更广泛的兼容性做出了有意识的权衡。对于不支持 KVM 的环境，ptrace 平台提供了唯一的选择。

## 15.7 systrap：ptrace 的演进

值得一提的是，gVisor 后来引入了 systrap 平台作为 ptrace 的改进版本。systrap 使用 `SIGSYS` 信号（通过 seccomp）来捕获系统调用，而不是 ptrace。其核心思想是：

1. 在 stub 进程中安装 seccomp 过滤器，将所有系统调用转换为 `SIGSYS` 信号。
2. `SIGSYS` 的信号处理器通过共享内存与 Sentry 通信，而不是通过 ptrace 的系统调用接口。
3. 这减少了上下文切换中的宿主系统调用次数，提升了性能。

systrap 的实现位于 `pkg/sentry/platform/systrap/` 目录下。它保留了 ptrace 平台的可移植性优势（不需要 KVM），同时通过减少进程间通信的系统调用开销来提升性能。

为什么这么设计？systrap 是 gVisor 团队在 ptrace 和 KVM 之间寻找平衡点的尝试。它证明了即使在不使用硬件虚拟化的情况下，也有优化系统调用拦截性能的空间。共享内存通信比 ptrace 系统调用更高效，因为它避免了内核态的中转。

## 15.8 选择 ptrace 还是 KVM

在实际部署中，选择哪个平台后端需要权衡多个因素：

### 选择 KVM 平台的场景

- **裸机或支持嵌套虚拟化的环境**：KVM 需要访问 `/dev/kvm` 设备。
- **系统调用密集型工作负载**：Web 服务器、数据库等频繁执行系统调用的应用。
- **对延迟敏感的服务**：每次系统调用的微秒级差异在高并发场景下可能产生显著的聚合影响。
- **生产环境的首选**：当硬件条件允许时，KVM 通常是更好的选择。

### 选择 ptrace 平台的场景

- **虚拟机环境**：许多云虚拟机不暴露 `/dev/kvm` 或不支持嵌套虚拟化。
- **容器内运行 gVisor**：在 Docker 容器内运行 gVisor（嵌套容器）时，通常没有 KVM 访问权限。
- **开发和测试**：ptrace 平台的部署门槛更低，适合快速验证。
- **安全要求极高的场景**：ptrace 平台不依赖 KVM 内核模块，减少了一个信任组件。
- **非 x86 架构**：某些 ARM 或其他架构的 KVM 支持可能不完善。

### 性能对比总结

| 工作负载类型 | ptrace 相对性能 | KVM 相对性能 |
|-------------|----------------|-------------|
| CPU 密集型 | ~95-100% 原生 | ~95-100% 原生 |
| 系统调用密集型 | ~40-60% 原生 | ~70-90% 原生 |
| I/O 密集型 | ~30-50% 原生 | ~50-70% 原生 |
| 内存密集型 | ~80-95% 原生 | ~90-98% 原生 |

注意：实际性能取决于具体的工作负载特征和硬件配置。上述数字仅为大致参考。

为什么这么设计？gVisor 提供多种平台后端的设计决策反映了一个现实：没有一种方案能在所有维度上都是最优的。通过将平台后端抽象为可插拔的接口（`pkg/sentry/platform/platform.go`），gVisor 允许用户根据自己的环境和需求选择最合适的方案。

## 15.9 跨平台兼容性

ptrace 平台的最大优势是其跨平台兼容性。由于 ptrace 是 POSIX 标准的一部分，几乎所有 Linux 系统都支持它。gVisor 的 ptrace 平台在以下环境中都可以正常工作：

- **x86_64 和 ARM64**：ptrace 接口在两种架构上都可用，尽管寄存器布局不同。gVisor 在 `pkg/sentry/platform/ptrace/` 中提供了架构特定的代码（如 `ptrace_amd64.go`、`ptrace_arm64.go`）来处理这些差异。
- **旧版内核**：ptrace 从 Linux 2.6 开始就支持 `PTRACE_SYSEMU`（最初是为了 UML），对内核版本的要求很低。
- **受限环境**：在没有 root 权限、没有 KVM 访问权限的环境中，ptrace 平台仍然可以工作（只要有 ptrace 权限）。

架构特定的差异主要体现在：

```go
// pkg/sentry/platform/ptrace/ptrace_amd64.go (示意)
func (c *context) getSystemCallNumber(regs *arch.Registers) uintptr {
    return uintptr(regs.Orig_rax) // x86_64 使用 orig_rax
}

// pkg/sentry/platform/ptrace/ptrace_arm64.go (示意)
func (c *context) getSystemCallNumber(regs *arch.Registers) uintptr {
    return uintptr(regs.Regs[8]) // ARM64 使用 X8 寄存器
}
```

为什么这么设计？跨平台兼容性对于 gVisor 的广泛采用至关重要。许多潜在的部署环境不支持 KVM——例如某些云提供商的虚拟机实例、CI/CD 环境、嵌入式系统等。如果 gVisor 只支持 KVM 平台，这些场景将被排除在外。ptrace 平台确保了 gVisor 的通用性。

## 15.10 安全特性

ptrace 平台的安全特性与 KVM 平台有所不同：

**优势方面**：
- 不依赖 KVM 内核模块，减少了宿主内核的攻击面。
- stub 进程可以进一步通过 seccomp 限制（除了 Sentry 自身的 seccomp 过滤器外）。
- ptrace 机制本身经过了长期的安全审计和使用验证。

**劣势方面**：
- stub 进程作为真实的 Linux 进程存在于宿主的进程表中，可能泄露部分信息。
- ptrace 接口的安全边界不如 KVM 的硬件隔离那么清晰——ptrace 的安全性依赖于内核的正确实现。
- 更多的宿主系统调用（每次上下文切换 4-5 次）意味着更大的宿主内核代码路径覆盖。

总体而言，ptrace 平台的安全性是充分的，但 KVM 平台在隔离强度上略胜一筹。在极高安全要求的场景中，KVM 的硬件隔离可能是更优的选择（前提是接受 KVM 模块本身作为信任组件）。

## 本章小结

ptrace 平台后端是 gVisor 最具可移植性的运行模式。它通过 `PTRACE_SYSEMU` 在系统调用到达宿主内核之前进行拦截，使用 stub 进程作为应用代码的执行容器，并通过 `/proc/pid/mem` 实现高效的跨进程内存访问。虽然每次系统调用拦截需要 4-5 次宿主系统调用导致延迟较高（约 10-20 微秒），但 ptrace 平台不依赖任何硬件虚拟化特性，可以在几乎所有 Linux 环境中运行。对于无法使用 KVM 的场景——如云虚拟机、嵌套容器、CI/CD 环境——ptrace 平台提供了可靠的替代方案。systrap 平台的出现进一步证明了在通用内核接口上仍有性能优化的空间。在选择平台时，应根据部署环境的硬件支持情况和工作负载的系统调用密集度来做出权衡。
