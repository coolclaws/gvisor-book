# 第11章 设备模型

> "Simplicity is prerequisite for reliability." —— Edsger W. Dijkstra

在传统的 Linux 内核中，设备模型是一个极其庞大且复杂的子系统。从字符设备到块设备，从 PCI 总线到 USB 控制器，内核需要管理数以千计的驱动程序和设备节点。然而，对于容器化的应用场景而言，绝大多数物理设备访问都是不必要的，甚至是危险的。gVisor 采取了一种截然不同的方式：只实现应用程序真正需要的少量虚拟设备，并将设备访问严格限制在安全边界之内。

## 11.1 设备抽象的基本架构

gVisor 中的设备模型围绕 `pkg/sentry/devices/` 目录展开，其核心设计理念是将设备视为特殊的文件系统节点。这与 Linux "一切皆文件" 的哲学一脉相承，但 gVisor 在实现上做了大幅简化。

在 gVisor 的 Sentry 中，设备通过 `vfs.Device` 接口来抽象。每个设备需要注册自己的 major 和 minor 编号，并提供 `Open` 方法来创建对应的文件描述符（`vfs.FileDescription`）。这种设计使得设备可以像普通文件一样被打开、读取和写入。

```go
// pkg/sentry/vfs/device.go
type Device interface {
    Open(ctx context.Context, mnt *Mount, d *Dentry, opts OpenOptions) (*FileDescription, error)
}
```

为什么这么设计？gVisor 选择将设备统一到 VFS 框架下，而不是像 Linux 内核那样维护独立的设备管理子系统，原因在于简洁性和安全性。统一的抽象减少了代码量，也减少了潜在的攻击面。在容器环境中，应用程序并不需要直接操作硬件，它们只需要少数几个标准设备的语义行为即可。

## 11.2 设备注册机制

gVisor 使用一个全局的设备注册表来管理所有可用的设备。在 `pkg/sentry/devices/` 下，各设备通过 `Register` 函数将自己注册到 VFS 层。

```go
// 设备注册示例
vfsObj.RegisterDevice(vfs.CharDevice, linuxDevMajor, linuxDevMinor, device, &vfs.RegisterDeviceOptions{})
```

注册表维护了一个从 `(type, major, minor)` 三元组到 `Device` 实例的映射。当用户态程序试图打开 `/dev/null` 时，devtmpfs 文件系统会查找匹配的注册设备，并调用其 `Open` 方法。

这种注册机制的设计意图是明确的：只有显式注册过的设备才能被访问。与 Linux 内核中通过 udev 或 devtmpfs 动态发现设备的方式不同，gVisor 的设备列表在编译时基本确定，运行时不会出现意外的设备节点。这是一种白名单策略——默认拒绝所有设备访问，仅允许已知安全的设备。

## 11.3 /dev/null 与 /dev/zero 的实现

`/dev/null` 和 `/dev/zero` 是最基础的两个虚拟设备，几乎所有的 Unix 应用程序都依赖它们。在 gVisor 中，这两个设备的实现极为精简。

`/dev/null` 的实现位于 `pkg/sentry/devices/memdev/` 目录下。它的 `Read` 方法始终返回 EOF（零字节读取），`Write` 方法则丢弃所有写入的数据并返回成功。整个实现不超过几十行代码：

```go
// nullDevice 的 Read 实现
func (nullDevice) Read(ctx context.Context, dst usermem.IOSequence, offset int64) (int64, error) {
    return 0, io.EOF
}

// nullDevice 的 Write 实现
func (nullDevice) Write(ctx context.Context, src usermem.IOSequence, offset int64) (int64, error) {
    return src.NumBytes(), nil
}
```

`/dev/zero` 的 `Read` 方法则使用 `dst.ZeroOut` 将目标缓冲区填充为零字节，而 `Write` 行为与 `/dev/null` 相同。

`/dev/full` 设备也在同一目录下实现，其 `Read` 行为与 `/dev/zero` 一致，但 `Write` 会返回 `ENOSPC` 错误，模拟磁盘满的情况。

为什么这么设计？这些设备的实现之所以如此简单，是因为它们本质上就是简单的数据源和数据汇。gVisor 没有试图模拟复杂的驱动程序栈，而是直接在用户空间实现这些设备的语义。这种方式完全避免了与宿主内核的交互，消除了通过设备文件进行攻击的可能性。

## 11.4 /dev/random 与 /dev/urandom

随机数设备是安全敏感型应用程序的关键依赖。gVisor 对 `/dev/random` 和 `/dev/urandom` 的实现位于 `pkg/sentry/devices/memdev/` 中。

与真实 Linux 内核不同，gVisor 的随机设备实现并不维护自己的熵池。相反，它通过宿主系统的随机数源（通常是 `getrandom` 系统调用）来获取随机数据。这是一个务实的设计决策——维护一个安全的熵池是极其复杂的工作，而且 Sentry 本身运行在宿主内核之上，直接复用宿主的随机数源既安全又高效。

```go
// randomDevice 的 Read 实现
func (randomDevice) Read(ctx context.Context, dst usermem.IOSequence, offset int64) (int64, error) {
    return dst.CopyOutFrom(ctx, safemem.FromIOReader{rand.Reader})
}
```

为什么这么设计？在密码学安全性方面，自行实现熵池不仅增加代码复杂度，还可能引入微妙的安全漏洞。通过委托给经过广泛审计的宿主内核随机数生成器，gVisor 在不牺牲安全性的前提下大幅简化了实现。值得注意的是，gVisor 中 `/dev/random` 和 `/dev/urandom` 的行为是相同的——都不会阻塞——这与现代 Linux 内核（5.6+）的行为一致。

## 11.5 TTY/PTY 支持

终端设备（TTY）和伪终端（PTY）的支持是容器运行交互式应用程序的基础。当用户执行 `docker exec -it` 时，底层就需要 PTY 设备的支持。

gVisor 的 PTY 实现位于 `pkg/sentry/devices/ttydev/` 以及 `pkg/sentry/fsimpl/devpts/` 目录下。整个 PTY 子系统包含以下核心组件：

- **Master/Slave 对**：每个伪终端由一个 master 端和一个 slave 端组成。master 端通常由终端模拟器（或容器运行时）持有，slave 端则作为应用程序的标准输入输出。
- **Line Discipline**：行规程处理器负责处理终端的行缓冲、回显、特殊字符（如 Ctrl+C）等行为。gVisor 实现了 `pkg/sentry/fsimpl/devpts/line_discipline.go` 中的行规程逻辑。
- **devpts 文件系统**：`/dev/pts/` 目录通过 devpts 文件系统来管理，每个新创建的 PTY slave 端都会在该目录下生成一个编号节点。

PTY 的打开流程从 `/dev/ptmx`（或 `/dev/pts/ptmx`）开始。当应用程序打开该设备时，系统分配一个新的 master/slave 对，master 端的文件描述符返回给调用者，slave 端的设备节点在 `/dev/pts/` 下创建。

```go
// pkg/sentry/fsimpl/devpts/devpts.go
func (fs *filesystem) newTerminal(ctx context.Context, masterKTTY *kernel.TTY) (*masterInode, error) {
    // 分配新的 PTY 编号
    // 创建 master 和 slave inode
    // ...
}
```

为什么这么设计？PTY 可能是 gVisor 设备模型中最复杂的部分，因为终端语义本身就极为复杂。gVisor 选择完整实现 POSIX 终端语义，而不是简单地透传到宿主设备，因为这样可以确保 PTY 操作完全在 Sentry 的控制之下。如果直接暴露宿主的 PTY 设备，恶意容器可能通过 `ioctl` 调用来影响宿主终端的行为。

## 11.6 设备访问的安全限制

gVisor 对设备访问的安全限制体现在多个层面：

**第一层：设备白名单。** 只有 gVisor 显式实现并注册的设备才能被访问。尝试打开任何未注册的设备节点都会返回 `ENODEV` 或 `EPERM` 错误。这意味着即使容器内的 `/dev/` 目录存在某个设备文件，如果 Sentry 没有对应的实现，该设备也无法被使用。

**第二层：无真实硬件访问。** gVisor 中的所有设备都是纯软件实现，不存在任何直接操作硬件的代码路径。`/dev/mem`、`/dev/port` 等危险设备根本不存在于 gVisor 的设备注册表中。

**第三层：权限控制。** 设备文件的权限检查遵循 gVisor 自身的权限模型。即使容器进程以 root 身份运行，其能力（capabilities）也受到 Sentry 的严格限制。

**第四层：ioctl 过滤。** 即使对于已注册的设备，gVisor 也仅实现了有限的 `ioctl` 命令。许多在真实内核中存在的 `ioctl` 操作在 gVisor 中会返回 `ENOTTY` 或 `ENOSYS`。这种选择性实现策略进一步缩小了攻击面。

为什么这么设计？设备驱动程序历来是 Linux 内核中安全漏洞的重灾区。据统计，超过 60% 的内核 CVE 与设备驱动相关。gVisor 通过完全消除物理设备驱动层，从根本上规避了这一类安全风险。

## 11.7 与真实内核设备模型的对比

Linux 内核的设备模型建立在 `kobject`、`kset`、`bus_type`、`device_driver` 等一系列复杂的数据结构之上。它需要支持设备的热插拔、电源管理、DMA 映射等高级功能。整个设备子系统的代码量在数十万行级别。

相比之下，gVisor 的设备模型可以用"极简"来形容：

| 特性 | Linux 内核 | gVisor |
|------|-----------|--------|
| 支持的设备类型 | 数千种 | 不到 10 种 |
| 驱动程序框架 | kobject/sysfs/udev | 简单注册表 |
| 硬件交互 | 直接操作硬件 | 无硬件交互 |
| 热插拔支持 | 完整支持 | 不支持 |
| 设备文件系统 | devtmpfs + udev | 静态 devtmpfs |
| ioctl 支持 | 完整 | 最小子集 |

这种巨大差异的根源在于设计目标不同。Linux 内核需要驱动真实的硬件，而 gVisor 只需要为容器化应用提供一个兼容的运行环境。gVisor 的设备模型是一个精心裁剪的子集，保留了应用程序兼容性所需的最小功能，同时最大限度地降低了复杂度和安全风险。

## 11.8 devtmpfs 文件系统

gVisor 的 devtmpfs 实现位于 `pkg/sentry/fsimpl/devtmpfs/` 目录下，它负责在容器的 `/dev/` 目录中创建必要的设备节点。与 Linux 内核的 devtmpfs 不同，gVisor 的版本完全是静态的——设备列表在 Sentry 启动时确定，运行期间不会变化。

devtmpfs 在初始化时创建以下标准设备节点：

- `/dev/null` (1, 3)
- `/dev/zero` (1, 5)
- `/dev/full` (1, 7)
- `/dev/random` (1, 8)
- `/dev/urandom` (1, 9)
- `/dev/tty` (5, 0)
- `/dev/ptmx` (5, 2)

每个节点的 major/minor 编号与 Linux 标准保持一致，确保了与现有应用程序的兼容性。设备节点通过 `CreateDeviceNode` 方法在 devtmpfs 中创建，该方法将 VFS dentry 与对应的设备注册信息关联起来。

为什么这么设计？保持与 Linux 设备编号的兼容性是必要的，因为许多应用程序（尤其是 C 库）会硬编码检查设备的 major/minor 编号。例如，`isatty()` 函数在某些实现中会通过 `stat` 系统调用检查设备编号来判断文件描述符是否关联到终端。

## 本章小结

gVisor 的设备模型体现了 "最小权限" 和 "纵深防御" 的安全原则。通过只实现少量必要的虚拟设备，完全避免真实硬件交互，并在多个层面施加访问控制，gVisor 将设备子系统从 Linux 内核中最大的攻击面之一转变为一个紧凑且易于审计的模块。这种设计选择牺牲了对物理设备的支持能力，但对于容器化工作负载而言，这是一个合理的权衡——应用程序获得了它们需要的设备语义，同时攻击者失去了一整类漏洞利用的途径。
