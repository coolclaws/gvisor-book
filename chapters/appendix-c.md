# 附录C 名词解释

> "The beginning of wisdom is the definition of terms."
> —— Socrates

本附录收录了本书中频繁出现的专业术语和缩写，按字母顺序排列，为每个词条提供简明的中文解释。对于 gVisor 特有的概念，还会指出其在源代码中的位置。

---

**9P**
一种网络文件系统协议，最初由 Plan 9 操作系统设计。在 gVisor 中，9P 协议用于 Sentry 和 Gofer 之间的文件系统通信。Sentry 通过 9P 客户端向 Gofer 发送文件操作请求，Gofer 在宿主机文件系统上执行后返回结果。相关实现位于 `pkg/p9/` 目录。后续版本中逐步被 LISAFS 替代。

**bluepill**
gVisor KVM 平台中的一个关键机制，指将应用程序的执行上下文"注入"到 KVM Guest 模式中运行的过程。名称来源于电影《黑客帝国》的隐喻——应用程序在不知情的情况下进入了一个受控环境。实现位于 `pkg/sentry/platform/kvm/bluepill.go`。

**capabilities**
Linux 内核的权限管理机制，将传统的超级用户权限（root）拆分为多个独立的能力单元（如 `CAP_NET_BIND_SERVICE`、`CAP_SYS_ADMIN` 等）。gVisor 在 Sentry 内部实现了 capability 检查机制，代码位于 `pkg/sentry/kernel/auth/` 目录。

**cgroup（Control Group）**
Linux 内核提供的资源限制和隔离机制，用于限制进程组的 CPU、内存、I/O 等资源使用。gVisor 的 Sentry 实现了 cgroup 的用户态模拟，位于 `pkg/sentry/fsimpl/cgroupfs/`。

**containerd**
一个行业标准的容器运行时守护进程，负责管理容器的完整生命周期（镜像管理、容器执行、存储、网络等）。gVisor 通过 containerd-shim-runsc-v1 与 containerd 集成。

**CRI（Container Runtime Interface）**
Kubernetes 定义的容器运行时接口标准，Kubelet 通过 CRI 与容器运行时（如 containerd、CRI-O）通信。

**directfs**
gVisor 中的一种文件系统访问模式，允许 Sentry 在特定条件下直接访问宿主机文件系统，绕过 Gofer 进程。这种模式减少了 IPC 开销，提升了文件 I/O 性能，但扩大了 Sentry 的系统调用权限。

**EPT（Extended Page Tables）**
Intel 处理器的硬件辅助内存虚拟化技术，允许 hypervisor 高效地管理 Guest 物理地址到宿主机物理地址的映射，无需通过软件进行影子页表维护。AMD 的对应技术称为 NPT（Nested Page Tables）。

**Gofer**
gVisor 架构中的文件系统代理进程，运行在容器的 mount namespace 中，负责代替 Sentry 执行宿主机文件系统操作。Gofer 接收来自 Sentry 的文件操作请求（通过 9P 或 LISAFS 协议），在宿主机上执行后返回结果。Gofer 的存在使得 Sentry 无需直接访问宿主机文件系统，是安全隔离的重要组成部分。相关代码位于 `runsc/fsgofer/` 目录。

**GSO（Generic Segmentation Offload）**
一种网络优化技术，允许网络栈发送超过 MTU 大小的数据包，由网卡或底层驱动负责拆分。gVisor 的 Netstack 支持 GSO 以减少数据包处理开销。

**GKE Sandbox**
Google Kubernetes Engine 提供的原生 gVisor 集成功能，通过在 GKE 节点池上启用 Sandbox，用户可以将特定 Pod 运行在 gVisor 隔离环境中。

**Kata Containers**
一个开源的安全容器运行时项目，通过轻量级虚拟机为每个容器提供硬件级别的隔离。与 gVisor 的用户态内核方案形成对比。

**KVM（Kernel-based Virtual Machine）**
Linux 内核内置的虚拟化基础设施，利用 Intel VT-x 或 AMD-V 硬件虚拟化扩展提供虚拟化能力。在 gVisor 中，KVM 被用作 Platform 的一种实现，用于高效地拦截系统调用——将应用程序运行在 Guest 模式下，系统调用触发 VM Exit 回到 Sentry。注意 gVisor 对 KVM 的使用与传统虚拟机不同，其目的是系统调用拦截而非完整的虚拟机隔离。

**LISAFS**
gVisor 自行设计的文件系统协议，用于替代 9P 作为 Sentry 与 Gofer 之间的通信协议。LISAFS 针对 gVisor 的使用模式进行了优化，减少了不必要的往返通信，提供了更好的性能。实现位于 `pkg/lisafs/` 目录。

**Namespace**
Linux 内核提供的资源隔离机制，包括 PID namespace、Network namespace、Mount namespace、User namespace、UTS namespace、IPC namespace 等。每种 namespace 隔离一类系统资源，使得进程看到的系统视图与其他进程不同。gVisor 在 Sentry 内部实现了 namespace 的模拟。

**Netstack**
gVisor 中完全用 Go 语言实现的用户态 TCP/IP 网络栈，独立于 Linux 内核网络栈运行。Netstack 从链路层开始实现了完整的网络协议栈，包括 ARP、IPv4、IPv6、TCP、UDP、ICMP 等协议。源代码位于 `pkg/tcpip/` 目录。

**OCI（Open Container Initiative）**
一个开放治理机构，负责制定容器运行时和镜像格式的行业标准。OCI Runtime Specification 定义了容器运行时必须实现的接口，runsc 是符合 OCI 标准的运行时实现。

**Platform**
gVisor 架构中的平台抽象层，负责系统调用拦截、内存映射管理和上下文切换。目前有两种主要实现：KVM 平台和 ptrace 平台。接口定义位于 `pkg/sentry/platform/platform.go`。

**ptrace**
Linux 内核提供的进程跟踪系统调用，允许一个进程（tracer）监视和控制另一个进程（tracee）的执行。gVisor 的 ptrace 平台利用 `PTRACE_SYSEMU` 操作来拦截应用程序的系统调用，而不将系统调用传递给宿主机内核。

**PTRACE_SYSEMU**
ptrace 的一个操作模式，专门为系统调用模拟设计。与普通的 `PTRACE_SYSCALL` 不同，`PTRACE_SYSEMU` 在系统调用入口处拦截后不会实际执行该系统调用，而是让 tracer（即 Sentry）完全接管。这是 gVisor ptrace 平台的核心机制。

**Ring 0 / Ring 3**
x86 处理器的特权级别（Protection Ring）机制。Ring 0 是最高特权级别，操作系统内核运行在此级别；Ring 3 是最低特权级别，用户态应用程序运行在此级别。在 gVisor 的 KVM 平台模式下，应用程序在 Guest 的 Ring 3 中运行，当发起系统调用时触发 VM Exit，Sentry 以宿主机 Ring 3 进程的身份处理。

**runsc**
gVisor 的 OCI 兼容容器运行时二进制，名称是"run Sandboxed Container"的缩写。runsc 实现了 OCI Runtime Specification 定义的命令（create、start、kill、delete 等），负责设置沙箱环境并启动 Sentry 和 Gofer 进程。源代码位于 `runsc/` 目录。

**RuntimeClass**
Kubernetes 中用于选择容器运行时的 API 资源。通过在 Pod spec 中指定 `runtimeClassName`，可以让不同的 Pod 使用不同的运行时（如 runc、runsc、kata-runtime），实现同一集群中的异构运行时部署。

**seccomp（Secure Computing Mode）**
Linux 内核提供的系统调用过滤机制。通过加载 BPF（Berkeley Packet Filter）规则，可以限制进程可使用的系统调用集合。gVisor 在两个层面使用 seccomp：一是 Sentry 自身被宿主机的 seccomp 过滤器约束，仅允许使用约 70 个宿主机系统调用（规则定义在 `runsc/boot/filter/` 目录）；二是 Sentry 可以在其内部为容器进程模拟 seccomp 过滤。

**Sentry**
gVisor 的核心组件，用 Go 语言实现的用户态操作系统内核。Sentry 拦截应用程序的所有系统调用，并在用户态重新实现这些系统调用的语义。它包含了进程调度器、内存管理器、虚拟文件系统、网络栈等完整的内核子系统。Sentry 作为一个普通的宿主机用户态进程运行，自身受 seccomp 过滤器保护。核心代码位于 `pkg/sentry/` 目录。

**TCB（Trusted Computing Base）**
可信计算基，指系统中所有对安全性至关重要的软硬件组件的总和。TCB 越小，可被审计和验证的范围越小，系统的安全性越容易保证。gVisor 的设计目标之一是缩小容器工作负载面临的 TCB。

**VFS2（Virtual File System 2）**
gVisor 中第二代虚拟文件系统实现，替代了早期的 VFS1。VFS2 重新设计了文件系统的抽象层，提供了更好的性能和更接近 Linux 的语义。所有具体文件系统（tmpfs、procfs、overlayfs 等）都基于 VFS2 框架实现。代码位于 `pkg/sentry/vfs/` 目录。

**virtio**
一种标准化的虚拟化 I/O 框架，定义了 Guest 与 hypervisor 之间高效通信的接口。常见的 virtio 设备包括 virtio-net（网络）、virtio-blk（块存储）、virtio-fs（文件系统）等。在 Kata Containers 架构中广泛使用。

**VM Exit**
在硬件虚拟化中，当 Guest 模式下的代码执行了某些敏感操作（如系统调用、访问特定寄存器）时，CPU 自动从 Guest 模式切换回 Host 模式的事件。gVisor 的 KVM 平台依赖 VM Exit 来拦截应用程序的系统调用。

**VSOCK（Virtual Socket）**
一种用于虚拟机与宿主机之间通信的 socket 类型（AF_VSOCK），不依赖传统的网络配置。在 Kata Containers 中，kata-agent 通过 VSOCK 与宿主机上的 kata-runtime 通信。

---

## 附录小结

本附录涵盖了理解 gVisor 及其生态系统所需的核心术语。这些概念横跨操作系统、虚拟化、容器技术和网络协议等多个领域，反映了 gVisor 项目本身的跨学科特性。建议读者在阅读本书时将本附录作为参考手册，遇到不熟悉的术语时随时翻阅。
