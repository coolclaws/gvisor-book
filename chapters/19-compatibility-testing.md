# 第 19 章 兼容性测试框架

> "Testing shows the presence, not the absence of bugs."
> —— Edsger W. Dijkstra

gVisor 的核心承诺是提供与 Linux 兼容的系统调用接口。要兑现这个承诺，仅靠代码审查和设计文档是不够的——需要一套严格的、可自动化的测试框架来持续验证兼容性。本章将深入分析 gVisor 的兼容性测试基础设施，包括系统调用测试套件的组织结构、测试运行器的实现原理，以及如何利用这套框架为 gVisor 贡献新的测试用例。

## 19.1 测试哲学与设计目标

gVisor 的兼容性测试遵循一个核心原则：**同一套测试必须能在原生 Linux 和 gVisor 上都通过**。这意味着测试用例不是针对 gVisor 的特定实现编写的，而是针对 Linux 的语义规范编写的。如果一个测试在原生 Linux 上通过但在 gVisor 上失败，那就说明 gVisor 存在兼容性问题；如果一个测试在两者上都失败，那说明测试本身有问题。

为什么选择这种"双重运行"的测试策略？因为 Linux 内核的行为规范分散在手册页、POSIX 标准、内核源码注释以及大量未文档化的历史行为中。仅靠阅读文档来编写测试，很容易遗漏 Linux 的实际行为细节。通过在原生 Linux 上运行测试，可以用 Linux 内核本身作为"参考实现"来验证测试用例的正确性。

这种策略的另一个好处是可以发现 Linux 内核版本之间的行为差异。某些系统调用的行为在不同内核版本中略有不同，gVisor 通常选择兼容最新的 LTS 内核版本。

## 19.2 系统调用测试套件

系统调用测试套件是 gVisor 兼容性测试的核心，位于 `test/syscalls/` 目录下。这个目录包含了数百个测试文件，覆盖了 Linux 的主要系统调用和子系统。

测试文件按照系统调用或功能域组织。以下是典型的目录结构：

```
test/syscalls/linux/
├── accept_bind_stream_test.cc
├── access_test.cc
├── brk_test.cc
├── chdir_test.cc
├── chmod_test.cc
├── chown_test.cc
├── clock_gettime_test.cc
├── clone_test.cc
├── dup_test.cc
├── epoll_test.cc
├── exec_test.cc
├── fcntl_test.cc
├── fork_test.cc
├── futex_test.cc
├── getdents_test.cc
├── ioctl_test.cc
├── mmap_test.cc
├── open_test.cc
├── pipe_test.cc
├── poll_test.cc
├── prctl_test.cc
├── pread64_test.cc
├── read_test.cc
├── readv_test.cc
├── rename_test.cc
├── select_test.cc
├── sendfile_test.cc
├── signal_test.cc
├── socket_test.cc
├── stat_test.cc
├── write_test.cc
└── ...
```

测试使用 C++ 编写，基于 Google Test 框架。为什么选择 C++ 而非 Go？因为系统调用测试需要直接调用 `syscall()` 函数，精确控制参数和检查返回值。C++ 提供了对系统调用接口的直接访问，不会像 Go 那样在运行时引入额外的抽象层（如 goroutine 调度、信号处理）。此外，许多测试需要使用 `fork()`、`clone()` 等涉及进程创建的系统调用，Go 的 goroutine 模型使得这类测试的编写变得复杂。

一个典型的测试文件结构如下：

```cpp
// test/syscalls/linux/open_test.cc
#include "test/util/test_util.h"
#include "test/util/temp_path.h"

namespace gvisor {
namespace testing {
namespace {

TEST(OpenTest, ReadOnly) {
    auto path = ASSERT_NO_ERRNO_AND_VALUE(TempPath::CreateFile());
    auto fd = ASSERT_NO_ERRNO_AND_VALUE(Open(path.path(), O_RDONLY));
    EXPECT_THAT(write(fd.get(), "hello", 5),
                SyscallFailsWithErrno(EBADF));
}

TEST(OpenTest, WriteOnly) {
    auto path = ASSERT_NO_ERRNO_AND_VALUE(TempPath::CreateFile());
    auto fd = ASSERT_NO_ERRNO_AND_VALUE(Open(path.path(), O_WRONLY));
    EXPECT_THAT(read(fd.get(), nullptr, 0),
                SyscallFailsWithErrno(EBADF));
}

TEST(OpenTest, NonExistentFile) {
    EXPECT_THAT(open("/tmp/nonexistent_file_12345", O_RDONLY),
                SyscallFailsWithErrno(ENOENT));
}

}  // namespace
}  // namespace testing
}  // namespace gvisor
```

## 19.3 测试辅助工具库

`test/util/` 目录提供了一套丰富的测试辅助工具，使得编写系统调用测试更加便捷和安全。

**test_util.h**：核心测试宏定义。`SyscallSucceeds()` 和 `SyscallFailsWithErrno()` 是最常用的断言宏，它们封装了对系统调用返回值和 errno 的检查。`ASSERT_NO_ERRNO_AND_VALUE()` 宏在系统调用失败时自动报告错误并终止测试。

**temp_path.h**：提供临时文件和目录的 RAII 管理。`TempPath::CreateFile()` 创建一个临时文件，当 `TempPath` 对象离开作用域时自动清理。这避免了测试因异常退出而留下垃圾文件的问题。

**file_descriptor.h**：提供文件描述符的 RAII 封装。`FileDescriptor` 对象在析构时自动调用 `close()`，防止文件描述符泄漏。

**capability_util.h**：提供 Linux capabilities 的查询和修改工具。许多系统调用的行为取决于进程的 capabilities（如 `CAP_SYS_ADMIN`、`CAP_NET_RAW`），测试需要在不同 capability 配置下验证行为。

这些工具的设计理念是让测试代码专注于"要测什么"，而不是"怎么设置测试环境"。良好的测试辅助工具大幅降低了编写新测试的门槛。

## 19.4 测试运行器基础设施

gVisor 使用 Bazel 作为构建系统，测试的构建和运行也通过 Bazel 管理。关键的测试规则定义在 `test/syscalls/BUILD` 文件中。

测试运行器 `test/runner/` 是整个测试基础设施的枢纽。它负责在不同的运行时环境中执行同一套测试：

```bash
# 在原生 Linux 上运行
bazel test //test/syscalls:open_test --test_arg=--runtime=native

# 在 gVisor (runsc) 上运行
bazel test //test/syscalls:open_test --test_arg=--runtime=runsc
```

测试运行器的工作流程如下：

1. 编译测试二进制文件
2. 根据指定的运行时创建执行环境（原生进程或 gVisor 容器）
3. 在目标环境中执行测试
4. 收集测试结果和输出日志
5. 聚合多个测试的结果，生成报告

为什么需要自定义的测试运行器而不直接用 Bazel 的内置测试机制？因为在 gVisor 上运行测试需要额外的步骤——创建 OCI bundle、启动 runsc、设置网络和文件系统——这些超出了 Bazel 标准测试规则的能力范围。自定义运行器封装了这些细节，使得测试编写者不需要关心运行时环境的差异。

gVisor 的持续集成（CI）系统会自动在每次代码提交时运行完整的测试套件。测试在 native 和 runsc 两种模式下都会运行，确保新代码不会引入兼容性回归。

## 19.5 兼容性矩阵

gVisor 维护了一个详细的系统调用兼容性矩阵，记录了每个系统调用的支持状态。兼容性信息可以在 gVisor 的官方文档中找到，同时也在源码中通过注释和测试标记进行维护。

系统调用的支持状态分为几个级别：

- **Full**：完全支持，通过了所有相关测试
- **Partial**：部分支持，某些参数组合或边界情况未实现
- **Stub**：存根实现，调用会成功但可能不执行实际操作
- **Unimplemented**：未实现，调用会返回 `ENOSYS`

在源码中，未实现的系统调用通常使用 `Unimplemented()` 宏或等效的错误处理来标记。`pkg/sentry/syscalls/linux/` 目录下的各个文件包含了具体的实现状态。

部分支持（Partial）的情况值得特别关注。以 `socket` 系统调用为例，gVisor 支持 `AF_INET`、`AF_INET6`、`AF_UNIX` 等常见的地址族，但可能不支持 `AF_NETLINK` 的所有消息类型或 `AF_PACKET` 的原始套接字。测试用例通常会为这些部分支持的情况添加特殊标记：

```cpp
TEST(SocketTest, NetlinkRouteGetLink) {
    SKIP_IF(!IsRunningOnGvisor());
    // 或者
    SKIP_IF(IsRunningOnGvisor());  // 如果只在原生 Linux 上运行
}
```

但这种条件跳过应该谨慎使用。理想情况下，所有测试都应该在两种环境中通过。`SKIP_IF` 只用于标记已知的、有计划修复的不兼容性。

## 19.6 已知不兼容性

尽管 gVisor 覆盖了 Linux 系统调用的大部分功能，仍然存在一些已知的不兼容性。这些不兼容性通常分为以下几类：

**设计性不兼容**：某些功能因安全考虑而有意不实现。例如，`ptrace` 系统调用的支持是有限的，因为完整的 ptrace 支持可能允许沙箱内的进程干扰 Sentry 的行为。同样，`perf_event_open` 等性能计数器接口未实现，因为它们可能泄露宿主机的微架构信息。

**资源性不兼容**：某些功能因实现复杂度过高而暂未实现。例如，完整的 inotify 支持需要在整个 VFS 层中维护通知链，这是一个工程量巨大的任务。gVisor 提供了基本的 inotify 支持，但某些边界情况可能与 Linux 行为不完全一致。

**语义性不兼容**：某些系统调用的微妙行为差异。例如，`/proc/[pid]/maps` 的输出格式可能与 Linux 略有不同，某些 `ioctl` 请求的返回值可能不完全匹配。这类差异通常不影响大多数应用程序，但可能影响依赖这些精确语义的工具（如调试器、性能分析工具）。

为什么不追求 100% 的兼容性？因为完全兼容意味着实现整个 Linux 内核的所有行为，包括那些未文档化的、依赖于实现细节的、甚至被视为 bug 的行为。gVisor 的策略是优先实现高频使用的功能和明确的 POSIX/Linux 语义，逐步扩展覆盖范围。

## 19.7 如何添加新的系统调用测试

为 gVisor 贡献新的测试用例是参与项目的最佳入口之一。以下是添加新测试的完整流程：

**步骤一：确定测试目标**。选择一个系统调用或功能点，阅读对应的 Linux 手册页（`man 2 <syscall>`），理解其完整语义。

**步骤二：创建测试文件**。在 `test/syscalls/linux/` 目录下创建新的测试文件（如果对应的文件尚不存在），或在现有文件中添加新的测试用例。

**步骤三：编写测试用例**。遵循项目的编码风格，使用提供的测试辅助工具：

```cpp
// test/syscalls/linux/example_test.cc
#include "test/util/test_util.h"

namespace gvisor {
namespace testing {
namespace {

TEST(ExampleTest, BasicFunctionality) {
    // 测试正常路径
    EXPECT_THAT(syscall(SYS_example, valid_arg),
                SyscallSucceeds());
}

TEST(ExampleTest, InvalidArgument) {
    // 测试错误路径
    EXPECT_THAT(syscall(SYS_example, invalid_arg),
                SyscallFailsWithErrno(EINVAL));
}

TEST(ExampleTest, PermissionDenied) {
    // 测试权限检查
    AutoCapability cap(CAP_SYS_ADMIN, false);
    EXPECT_THAT(syscall(SYS_example, privileged_arg),
                SyscallFailsWithErrno(EPERM));
}

}  // namespace
}  // namespace testing
}  // namespace gvisor
```

**步骤四：添加构建规则**。在 `test/syscalls/BUILD` 文件中为新测试添加 `syscall_test` 规则：

```python
syscall_test(
    test = "//test/syscalls/linux:example_test",
)
```

**步骤五：验证测试**。首先在原生 Linux 上运行测试，确保所有用例通过。然后在 gVisor 上运行，观察是否有失败的用例。如果有失败，分析是 gVisor 的 bug 还是测试本身的问题。

**步骤六：提交 PR**。将测试代码和对应的兼容性修复（如果有的话）一起提交。gVisor 项目鼓励在同一个 PR 中包含测试和修复。

## 19.8 测试的分类与标签

gVisor 的测试使用标签系统进行分类管理：

- **size 标签**：`small`、`medium`、`large`，指示测试的执行时间和资源需求
- **platform 标签**：标记测试在哪些平台上可以运行（ptrace、kvm、systrap）
- **requires 标签**：标记测试的前置条件（如 `requires-net`、`requires-root`）

测试标签对于 CI 系统的高效运行至关重要。在常规提交验证中，可能只运行 `small` 和 `medium` 测试以加快反馈速度，而 `large` 测试在合并前或定期 nightly build 中运行。

gVisor 还维护了一套"不稳定测试"列表（flaky tests），用于标记那些偶尔失败但已知不是真正 bug 的测试。这些测试通常涉及时序敏感的操作（如超时、竞态条件），在 gVisor 的虚拟化环境中比原生 Linux 更容易触发。团队持续投入精力消除不稳定测试，因为它们会侵蚀开发者对测试系统的信任。

## 本章小结

本章深入分析了 gVisor 的兼容性测试框架。测试套件位于 `test/syscalls/` 目录下，使用 C++ 和 Google Test 框架编写，覆盖了 Linux 的主要系统调用。"同一套测试在原生 Linux 和 gVisor 上双重运行"的策略以 Linux 内核作为参考实现，有效保证了兼容性验证的准确性。自定义的测试运行器封装了不同运行时环境的差异，丰富的测试辅助工具降低了测试编写的门槛。理解这套测试框架不仅有助于使用 gVisor，也为参与社区贡献提供了清晰的路径。
