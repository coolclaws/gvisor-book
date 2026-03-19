# 第 9 章 网络栈（netstack）

> "TCP/IP 协议栈是互联网的心脏。理解它，就是理解现代网络通信的基石。"
> —— W. Richard Stevens,《TCP/IP Illustrated》

gVisor 最引人注目的技术成就之一，是完全用 Go 语言从零实现了一个 TCP/IP 协议栈——netstack。这不是对 Linux 网络栈的封装或代理，而是一个独立的、完整的网络协议实现，涵盖了从链路层到传输层的全部功能。本章将深入分析 netstack 的架构设计、核心数据结构、TCP 实现、数据包流转路径以及性能特征。

## 9.1 为什么用 Go 重写 TCP/IP

在讨论 netstack 的技术细节之前，有必要理解 gVisor 团队为什么做出这个看似极端的决定。原因有三：

**安全隔离**：如果 gVisor 使用宿主内核的网络栈，那么每一个网络系统调用都必须透传给宿主内核，这意味着沙箱内的恶意应用可以通过网络相关的系统调用攻击宿主内核。历史上，Linux 网络子系统是安全漏洞的重灾区。自行实现网络栈，可以将网络协议处理完全限制在 Sentry 进程内部。

**完整控制**：使用自己的网络栈意味着 gVisor 可以精确控制网络行为——例如 TCP 拥塞控制策略、超时参数、缓冲区管理等，而无需依赖宿主内核的配置。

**可移植性**：netstack 不依赖 Linux 特定的 API，理论上可以在任何支持 Go 的平台上运行。

### 为什么这么设计

用 Go 实现网络栈有明显的性能代价——Go 的垃圾回收、goroutine 调度、内存分配模式都不如 C 语言实现的 Linux 网络栈高效。但 gVisor 的设计哲学是"安全优先"，在安全性和性能之间选择了前者。事实上，对于大多数容器化工作负载（Web 服务、微服务），netstack 的性能已经足够实用。

## 9.2 Stack：网络栈的入口

netstack 的核心是 `Stack` 结构体，定义在 `pkg/tcpip/stack/stack.go` 中。Stack 是整个网络栈的协调者，管理着：

- **NIC 集合**：所有网络接口卡（Network Interface Card）的注册和管理。
- **路由表**：IP 路由规则，决定数据包从哪个 NIC 发出。
- **协议注册表**：已注册的网络层和传输层协议。
- **端口管理器**：分配和管理 TCP/UDP 端口号。
- **全局配置**：TCP 参数、IP 转发开关等。

`Stack` 在 gVisor 启动时由 `pkg/sentry/socket/netstack/` 中的初始化代码创建。一个 Sentry 实例通常只有一个 Stack 实例，所有的 socket 操作最终都通过这个 Stack 进行。

创建 Stack 时需要注册所需的协议：

```go
s := stack.New(stack.Options{
    NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol, ipv6.NewProtocol, arp.NewProtocol},
    TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol, icmp.NewProtocol4, icmp.NewProtocol6},
})
```

这种显式注册的设计使得 netstack 的组成是可配置的——理论上可以只启用需要的协议，减少攻击面。

## 9.3 NIC 抽象

NIC（Network Interface Card）抽象定义在 `pkg/tcpip/stack/nic.go` 中。每个 NIC 代表一个网络接口，它连接了 netstack 的协议处理逻辑和底层的数据包传输通道。

NIC 的底层通过 `LinkEndpoint` 接口（`pkg/tcpip/stack/registration.go`）与外界交互。gVisor 提供了多种 LinkEndpoint 实现：

- **FD-based endpoint**（`pkg/tcpip/link/fdbased/`）：通过文件描述符（如 TUN/TAP 设备）发送和接收数据包。这是 gVisor 在生产环境中最常用的方式。
- **Channel endpoint**（`pkg/tcpip/link/channel/`）：基于 Go channel 的内存通道，主要用于测试。
- **Loopback endpoint**（`pkg/tcpip/link/loopback/`）：环回接口，发送的包直接返回给接收路径。
- **Sniffer endpoint**（`pkg/tcpip/link/sniffer/`）：包装其他 endpoint，添加抓包能力。

### 为什么这么设计

将 NIC 和 LinkEndpoint 分离，使得 netstack 可以运行在不同的 I/O 模型之上。在容器环境中，gVisor 通常使用 FD-based endpoint 连接到宿主网络命名空间中的 veth 设备。在单元测试中，使用 channel endpoint 可以完全在内存中模拟网络通信，无需真实的网络设备。这种分层设计大大提高了 netstack 的可测试性。

## 9.4 IP 层

IP 层的实现分布在 `pkg/tcpip/network/ipv4/` 和 `pkg/tcpip/network/ipv6/` 目录中。IPv4 和 IPv6 的协议处理器分别实现了 `NetworkProtocol` 接口。

IP 层的核心职责：

- **数据包接收**：从 NIC 接收入站数据包，解析 IP 头部，根据目的地址决定是本地处理还是转发。
- **数据包发送**：为出站数据包添加 IP 头部，查找路由确定出站 NIC 和下一跳。
- **分片与重组**：处理 IP 分片（fragmentation）和重组（reassembly）。IPv4 的分片实现在 `pkg/tcpip/network/ipv4/ipv4.go` 中，重组逻辑在 `pkg/tcpip/network/ip/generic_multicast_protocol.go` 相关模块中。
- **ICMP 处理**：响应 ping 请求、发送目的不可达消息等。

路由查找逻辑在 `Stack.FindRoute()` 方法中实现。它遍历路由表，根据目的地址匹配最具体的路由条目，返回一个 `Route` 对象，包含出站 NIC、源地址、网关地址等信息。

## 9.5 TCP 实现

TCP 是 netstack 中最复杂的协议，实现位于 `pkg/tcpip/transport/tcp/` 目录。这个目录包含数千行 Go 代码，涵盖了 TCP 协议的完整状态机。

### 连接建立

TCP 连接建立遵循标准的三次握手。监听端（`endpoint` 处于 `StateListen` 状态）维护两个队列：

- **SYN 队列**（半连接队列）：存放已收到 SYN 但尚未完成三次握手的连接。实现使用了 SYN cookie 机制来防御 SYN flood 攻击。
- **Accept 队列**（全连接队列）：存放已完成三次握手等待 `accept` 的连接。

连接建立的代码主要在 `pkg/tcpip/transport/tcp/accept.go` 中。

### 数据传输

TCP 的数据传输涉及以下关键组件：

- **发送缓冲区**（`sndBuf`）：缓存应用层写入的数据，等待发送。发送逻辑在 `pkg/tcpip/transport/tcp/snd.go` 中，实现了 Nagle 算法、滑动窗口等机制。
- **接收缓冲区**（`rcvBuf`）：缓存从网络接收但尚未被应用读取的数据。实现在 `pkg/tcpip/transport/tcp/rcv.go` 中。
- **重传机制**：使用定时器跟踪未确认的 segment，超时后触发重传。重传超时（RTO）的计算遵循 RFC 6298。
- **拥塞控制**：支持多种拥塞控制算法，包括 CUBIC（`pkg/tcpip/transport/tcp/cubic.go`）和 Reno。拥塞控制器在 `snd.go` 中被调用。
- **SACK**（Selective Acknowledgment）：支持 TCP SACK 选项，允许接收端告知发送端哪些 segment 已经收到，从而避免不必要的重传。

### 连接终止

TCP 连接终止支持正常关闭（四次挥手）和异常关闭（RST）。`TIME_WAIT` 状态的处理确保了延迟的数据包不会干扰新连接。

### 为什么这么设计

netstack 的 TCP 实现选择了"正确性优先"的策略。它严格遵循 RFC 规范，实现了包括 SACK、窗口缩放、时间戳选项在内的各种 TCP 扩展。这种完整性的代价是代码复杂度高——TCP 协议本身就是极其复杂的状态机。gVisor 的选择是：与其实现一个简化但可能导致兼容性问题的 TCP，不如投入更多工程资源实现完整的 TCP。

## 9.6 数据包流转路径

理解 netstack 中数据包的完整流转路径，有助于把握整个架构：

### 发送路径（应用 -> 网络）

```
1. 应用调用 write/sendto 系统调用
2. Sentry 转发到 socket 层（pkg/sentry/socket/netstack/）
3. socket 层调用 TCP/UDP endpoint 的 Write 方法
4. 传输层添加 TCP/UDP 头部，数据放入发送缓冲区
5. 传输层调用 IP 层的发送方法
6. IP 层查找路由，添加 IP 头部
7. IP 层调用 NIC 的发送方法
8. NIC 调用 LinkEndpoint.WritePacket() 发送到网络
```

### 接收路径（网络 -> 应用）

```
1. LinkEndpoint 从网络读取数据包
2. NIC.DeliverNetworkPacket() 将包传递给 IP 层
3. IP 层解析头部，根据协议号分发给传输层
4. TCP/UDP 协议处理器查找匹配的 endpoint
5. 数据放入 endpoint 的接收缓冲区
6. 通知等待的 goroutine（通过 waiter 机制）
7. 应用调用 read/recvfrom 系统调用读取数据
```

数据包在整个路径中以 `PacketBuffer`（`pkg/tcpip/stack/packet_buffer.go`）的形式传递。`PacketBuffer` 使用 `buffer.Buffer` 来管理数据，支持零拷贝的头部 prepend 操作。

## 9.7 Socket 实现

gVisor 中的 socket 实现连接了 Sentry 的系统调用层和 netstack。核心代码在 `pkg/sentry/socket/netstack/netstack.go` 中。

每个 socket 系统调用（`socket`、`bind`、`listen`、`accept`、`connect`、`read`、`write`、`setsockopt`、`getsockopt` 等）都被映射到 netstack endpoint 的对应方法。socket 层还处理：

- **文件描述符集成**：socket 是一个 `FileDescription`，支持 `read`、`write`、`poll` 等文件操作。
- **sockopt 转换**：将 Linux socket option 常量转换为 netstack 的内部表示。
- **地址格式转换**：在 Linux `sockaddr` 结构体和 netstack 的 `tcpip.FullAddress` 之间转换。

## 9.8 AF_NETLINK 支持

gVisor 实现了部分 AF_NETLINK socket 支持（`pkg/sentry/socket/netlink/`），主要用于满足容器内程序查询网络配置的需求。

支持的 netlink 协议族包括：

- **NETLINK_ROUTE**：路由信息查询，如 `ip addr show`、`ip route show` 等命令所需。
- **NETLINK_GENERIC**：通用 netlink 协议。

### 为什么这么设计

AF_NETLINK 的实现是出于兼容性考虑。许多容器内的应用和工具（如 `iproute2`）使用 netlink socket 来查询网络配置。不支持 netlink 会导致这些工具失败，影响用户体验。gVisor 选择实现最常用的查询操作，而不支持配置修改操作（因为网络配置应由 gVisor 外部管理）。

## 9.9 性能特征

netstack 的性能特征与 Linux 内核网络栈有显著差异：

**延迟**：由于 netstack 运行在用户态，每个数据包不需要内核态/用户态切换，但 Go 的调度和内存分配引入了额外开销。总体而言，小包延迟通常比 Linux 内核栈高 10-50%。

**吞吐量**：大流量场景下，netstack 的吞吐量受限于 Go 的内存分配器和垃圾回收器。通过使用 `PacketBuffer` 的零拷贝设计和对象池化技术，gVisor 团队持续优化这一指标。

**并发性能**：netstack 利用 Go 的 goroutine 实现了天然的并发处理——每个 TCP 连接的处理可以在独立的 goroutine 中进行，无需显式的多线程编程。

**优化方向**：gVisor 团队持续在以下方面优化性能：
- 减少内存分配和 GC 压力（对象池化、buffer 复用）
- 优化热路径的锁竞争
- 改进数据包的批处理能力（GSO/GRO 支持）
- 使用 `AF_XDP` 等高性能 I/O 接口替代传统的 TUN/TAP

## 本章小结

本章全面剖析了 gVisor 的 netstack——一个完全用 Go 实现的 TCP/IP 协议栈。Stack 结构体作为网络栈的中枢，协调了 NIC、路由、协议注册等各个组件。NIC 抽象通过 LinkEndpoint 接口与底层 I/O 解耦。IP 层实现了完整的 IPv4/IPv6 处理，包括分片重组和路由查找。TCP 实现涵盖了三次握手、数据传输、拥塞控制、SACK 等完整语义。数据包从应用到网络的完整流转路径展现了 netstack 的分层架构。AF_NETLINK 的部分支持确保了容器内工具的兼容性。netstack 的设计体现了 gVisor "安全优先"的核心理念——用性能换取了完全在用户态运行网络栈的安全优势。
