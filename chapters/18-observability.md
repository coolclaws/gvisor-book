# 第 18 章 可观测性（strace、调试工具）

> "Debugging is twice as hard as writing the code in the first place."
> —— Brian Kernighan

一个运行在用户态的内核，如果不能被有效地观测和调试，就如同一个黑盒子——出了问题无从下手。gVisor 在设计之初就将可观测性作为重要目标，提供了从系统调用跟踪、性能剖析到运行时监控的完整工具链。本章将深入分析 gVisor 的可观测性基础设施，展示如何利用这些工具诊断和解决实际问题。

## 18.1 内置 strace 机制

gVisor 最强大的调试工具之一是其内置的系统调用跟踪功能，实现位于 `pkg/sentry/strace/` 目录下。与 Linux 原生的 `strace` 工具不同，gVisor 的 strace 直接集成在 Sentry 内核中，无需额外的 ptrace 附加，因此对性能的影响相对较小。

启用 strace 非常简单，只需在 runsc 启动时添加 `--strace` 标志：

```bash
runsc --strace --strace-log-size=1024 run my-container
```

strace 的核心实现在 `pkg/sentry/strace/strace.go` 中。当系统调用进入 Sentry 的分发逻辑时，strace 模块会拦截调用的入口和出口：

```go
// pkg/sentry/strace/strace.go
func LogSyscallEntry(t *kernel.Task, sysno uintptr, args arch.SyscallArguments) {
    // 记录系统调用名称和参数
    name, _ := syscallTable.Lookup(sysno)
    // 格式化参数，根据系统调用类型解析具体含义
    formatArgs(t, sysno, args)
}

func LogSyscallExit(t *kernel.Task, sysno uintptr, ret uintptr, err error) {
    // 记录返回值和错误码
}
```

为什么要自己实现 strace 而不复用 Linux 的 strace？这个设计决策有深层原因。Linux 的 strace 基于 ptrace 系统调用工作，而 gVisor 的 Sentry 本身可能就运行在 ptrace 模式下（作为系统调用拦截机制）。两层 ptrace 嵌套不仅技术上复杂，而且性能开销巨大。更重要的是，gVisor 内置的 strace 可以提供比 Linux strace 更丰富的信息——它不仅知道系统调用的参数和返回值，还能访问 Sentry 内部的状态，输出与 gVisor 实现相关的调试信息。

strace 的输出格式经过精心设计，兼顾了可读性和信息密度。每条记录包括：

- 时间戳和 goroutine/task ID
- 系统调用名称
- 格式化的参数（结构体字段会被展开）
- 返回值和 errno

`pkg/sentry/strace/` 目录下的各个文件分别负责不同类型参数的格式化：`socket.go` 处理 socket 相关的地址和标志，`signal.go` 处理信号掩码的展示，`open.go` 处理文件打开标志的解析。这种模块化的设计使得添加新系统调用的 strace 支持非常方便。

## 18.2 调试日志系统

gVisor 的日志系统位于 `pkg/log/` 目录下，提供了分级日志功能。通过 `--debug` 和 `--debug-log` 标志可以启用详细的调试日志：

```bash
runsc --debug --debug-log=/tmp/runsc-debug/ run my-container
```

日志系统支持多种输出后端：

- 文件输出：每个沙箱组件（Sentry、Gofer 等）可以输出到独立的日志文件
- 标准错误输出：适合开发调试
- JSON 格式：方便日志聚合系统解析

为什么要设计独立的日志系统而不使用 Go 标准库的 `log` 包？gVisor 的日志需求超越了标准库的能力。首先，Sentry 内部的日志需要关联到具体的 Task（容器中的进程），以便在多容器环境中区分不同进程的行为。其次，日志的输出不能依赖于正在模拟的文件系统——Sentry 的日志需要直接写入宿主机文件系统，绕过 VFS 层。这种"自举"问题要求日志系统在 Sentry 完全初始化之前就能工作。

调试日志的一个常见使用模式是在出现兼容性问题时启用。当应用程序在 gVisor 上的行为与原生 Linux 不同时，调试日志可以帮助定位差异的具体来源——是系统调用参数解析的差异，还是某个未实现的功能被触发。

## 18.3 性能剖析（pprof）

gVisor 的 Sentry 进程是一个标准的 Go 程序，因此天然支持 Go 的 pprof 性能剖析工具。通过 `--profile` 标志可以启用 pprof 端点：

```bash
runsc --profile debug run my-container
```

启用后，可以使用标准的 Go pprof 工具进行分析：

```bash
# CPU 剖析
go tool pprof http://localhost:6060/debug/pprof/profile?seconds=30

# 内存分配剖析
go tool pprof http://localhost:6060/debug/pprof/heap

# Goroutine 剖析
go tool pprof http://localhost:6060/debug/pprof/goroutine

# 阻塞剖析
go tool pprof http://localhost:6060/debug/pprof/block
```

pprof 对于性能优化至关重要。通过 CPU 剖析，可以识别 Sentry 中的热点函数——最常见的热点包括系统调用分发逻辑、内存管理路径和网络栈处理。通过内存剖析，可以发现内存泄漏或过度分配的问题。

gVisor 还在 `runsc/cmd/debug.go` 中实现了一组调试子命令，提供更便捷的剖析接口：

```bash
# 收集 CPU profile
runsc debug --profile-cpu=/tmp/cpu.prof <container-id>

# 收集 heap profile
runsc debug --profile-heap=/tmp/heap.prof <container-id>

# 收集堆栈跟踪
runsc debug --stacks <container-id>
```

为什么选择 pprof 而不是其他剖析工具？pprof 是 Go 生态中最成熟的剖析工具，与 Go 运行时深度集成。对于用 Go 编写的 Sentry 来说，pprof 提供了最准确和最全面的性能数据。同时，pprof 的 Web UI 和火焰图支持使得性能分析变得直观易懂。

## 18.4 /proc 文件系统模拟

gVisor 在沙箱内模拟了 Linux 的 `/proc` 文件系统，实现位于 `pkg/sentry/fsimpl/proc/` 目录下。这个模拟的 `/proc` 不仅为容器内的应用程序提供了预期的接口，也是观测沙箱内部状态的重要窗口。

模拟的 `/proc` 目录结构包括：

- `/proc/[pid]/status`：进程状态信息
- `/proc/[pid]/stat`：进程统计信息
- `/proc/[pid]/maps`：虚拟内存映射
- `/proc/[pid]/fd/`：文件描述符列表
- `/proc/meminfo`：内存使用信息
- `/proc/cpuinfo`：CPU 信息
- `/proc/net/`：网络统计信息
- `/proc/sys/`：内核参数

`pkg/sentry/fsimpl/proc/tasks.go` 和 `pkg/sentry/fsimpl/proc/task.go` 分别实现了 `/proc` 根目录和 `/proc/[pid]` 子目录的文件节点。每个文件节点都实现了 `vfs.DynamicBytesSource` 接口，在读取时动态生成内容：

```go
// pkg/sentry/fsimpl/proc/task_files.go
type statusData struct {
    task *kernel.Task
}

func (s *statusData) Generate(ctx context.Context, buf *bytes.Buffer) error {
    // 从 task 中读取状态信息并格式化输出
    fmt.Fprintf(buf, "Name:\t%s\n", s.task.Name())
    fmt.Fprintf(buf, "State:\t%s\n", s.task.StateStatus())
    // ...
}
```

为什么要模拟 `/proc` 而不是直接暴露宿主机的 `/proc`？这涉及安全和正确性两个方面。安全方面，宿主机的 `/proc` 包含了大量敏感信息（如其他进程的信息、内核版本等），暴露给沙箱内的应用程序是不可接受的。正确性方面，沙箱内的进程有自己独立的 PID 命名空间，应该看到的是沙箱内的 PID，而非宿主机的 PID。gVisor 通过完全模拟 `/proc` 来同时满足这两个需求。

需要注意的是，gVisor 的 `/proc` 模拟并非完全覆盖了 Linux `/proc` 的所有文件。某些不常用的或安全敏感的文件可能未被实现，读取时会返回 `ENOENT` 或空内容。这可能导致某些依赖特定 `/proc` 文件的监控工具无法在 gVisor 中正常工作。

## 18.5 运行时监控与指标导出

gVisor 提供了一套指标导出机制，允许将 Sentry 的内部运行状态暴露给外部监控系统。指标相关的代码位于 `pkg/metric/` 目录下。

gVisor 导出的指标包括：

- 系统调用计数和延迟分布
- 内存使用量（应用内存、内核内存、页缓存）
- 网络统计（发送/接收字节数、丢包率、连接数）
- 文件系统操作计数
- 平台相关指标（上下文切换次数、信号处理次数）

指标的定义使用类型安全的 Go 结构：

```go
// pkg/metric/metric.go
var (
    SyscallCount = MustCreateNewUint64Metric("/sentry/syscalls",
        false, /* cumulative */
        "Total number of syscalls executed.")

    NetworkBytesSent = MustCreateNewUint64Metric("/netstack/bytes_sent",
        false, /* cumulative */
        "Total bytes sent.")
)
```

这些指标可以通过 Prometheus 格式导出，方便集成到现有的监控基础设施中。在 GKE Sandbox 环境中，这些指标被自动采集并展示在 Cloud Monitoring 控制台中。

为什么 gVisor 需要自己的指标系统而不直接使用 Prometheus 客户端库？因为 Sentry 运行在一个受限的环境中，不能随意引入外部依赖。此外，gVisor 的指标需要支持多种导出格式（不仅限于 Prometheus），并且需要在 Sentry 内部以极低的开销运行——热路径上的指标更新不能引入锁竞争或内存分配。

## 18.6 问题诊断方法论

当应用程序在 gVisor 上出现问题时，以下诊断步骤通常是有效的：

**第一步：确认是否为兼容性问题**。启用 strace，观察是否有 `ENOSYS`（未实现的系统调用）或意外的错误返回值。许多问题源于应用程序使用了 gVisor 尚未实现的系统调用或功能。

```bash
runsc --strace --strace-syscalls=all run my-container 2>&1 | grep ENOSYS
```

**第二步：检查调试日志**。启用 `--debug` 标志，查看 Sentry 内部是否有错误或警告信息。调试日志通常能揭示问题的根本原因。

**第三步：性能剖析**。如果问题表现为性能下降而非功能异常，使用 pprof 收集 CPU 和内存剖析数据，识别瓶颈所在。

**第四步：对比测试**。在原生 Linux（runc）上运行相同的容器，对比行为差异。这有助于区分是 gVisor 的问题还是应用程序本身的问题。

**第五步：查看已知问题**。gVisor 项目在 GitHub Issues 中维护了详细的兼容性矩阵和已知问题列表。很多常见问题已经有了解决方案或 workaround。

## 18.7 跟踪点与事件系统

gVisor 在关键路径上埋设了跟踪点（trace points），用于记录系统行为的细节。这些跟踪点分布在 Sentry 的各个子系统中：

- **调度跟踪**：Task 的创建、切换、退出事件
- **内存跟踪**：页面分配、映射、回收事件
- **网络跟踪**：连接建立、数据传输、超时事件
- **文件系统跟踪**：文件打开、读写、关闭事件

跟踪信息的收集通过 `pkg/sentry/kernel/` 中的事件通知机制实现。当特定事件发生时，注册的观察者会收到通知并记录相关信息。

这种事件驱动的跟踪系统的设计理念是"按需开启"——在正常运行时不产生任何开销，只在显式启用时才开始收集数据。这对于生产环境至关重要，因为常驻的跟踪开销即使很小，在长时间运行后也会累积。

gVisor 还支持通过 `runsc events` 命令实时查看容器的资源使用统计：

```bash
runsc events <container-id>
```

这个命令输出 OCI 标准的容器统计信息，包括 CPU 使用率、内存使用量、网络统计等，可以与 Docker 和 Kubernetes 的监控集成。

## 18.8 日志与安全的平衡

可观测性工具本身可能成为安全风险。详细的日志和跟踪信息可能包含敏感数据——系统调用参数中可能包含文件路径、网络地址甚至密钥内容。gVisor 对此采取了谨慎的策略：

- strace 默认关闭，必须显式启用
- 日志输出到宿主机文件系统，不对沙箱内的进程可见
- pprof 端点默认不开启，需要通过配置参数启用
- 指标数据经过聚合，不包含单次请求的详细信息

这种设计反映了安全系统的一个基本原则：调试功能不应该成为攻击面。gVisor 确保所有可观测性工具的控制权都在沙箱外部（宿主机管理员），沙箱内的应用程序无法自行启用这些功能。

## 本章小结

本章详细介绍了 gVisor 的可观测性基础设施。内置的 strace 机制提供了零配置的系统调用跟踪能力，调试日志系统支持分级日志输出，pprof 集成提供了专业的性能剖析工具。模拟的 `/proc` 文件系统既满足了应用程序的需求，也为沙箱状态的观测提供了标准接口。指标导出机制和事件跟踪系统则为生产环境的监控运维提供了数据基础。这些工具共同构成了 gVisor 的可观测性体系，使得这个用户态内核不再是黑盒，而是一个可以被充分理解和调试的系统。
