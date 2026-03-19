# 第 16 章 容器运行时集成（Docker/Kubernetes）

> "Any sufficiently advanced technology is indistinguishable from magic."
> —— Arthur C. Clarke

gVisor 作为一个用户态内核，其技术再精妙，最终也需要融入现有的容器生态系统才能发挥价值。本章将深入分析 gVisor 如何与 Docker、containerd 以及 Kubernetes 进行集成，探讨 `containerd-shim-runsc-v1` 的实现原理、RuntimeClass 机制，以及 GKE Sandbox 的生产级部署方案。

## 16.1 OCI 运行时规范与 runsc

gVisor 的命令行入口是 `runsc`，它实现了 OCI（Open Container Initiative）运行时规范。OCI 规范定义了容器的生命周期管理接口，包括 `create`、`start`、`kill`、`delete` 等标准操作。runsc 的入口代码位于 `runsc/main.go`，通过子命令模式分发到各个生命周期处理函数。

为什么选择实现 OCI 规范而不是自定义接口？这是一个务实的设计决策。OCI 规范是容器行业的事实标准，Docker 的默认运行时 runc 也实现了同一套规范。通过兼容 OCI 接口，gVisor 可以作为 runc 的"替换品"（drop-in replacement）无缝接入现有的容器编排体系，大幅降低了用户的迁移成本。

runsc 支持丰富的配置标志（flags），主要定义在 `runsc/config/config.go` 中。这些标志控制着 gVisor 的核心行为：

- `--platform`：选择系统调用拦截平台（ptrace 或 KVM）
- `--network`：网络模式配置（sandbox、host、none）
- `--file-access`：文件访问模式（exclusive、shared）
- `--overlay`：是否启用 overlay 文件系统
- `--strace`：是否开启系统调用跟踪
- `--debug`：调试日志控制
- `--num-network-channels`：网络通道数量

这些标志的设计体现了 gVisor 对不同使用场景的灵活适配能力。例如，`--file-access=shared` 模式虽然性能较低，但允许宿主机和沙箱同时访问文件系统，这在开发环境中非常有用。

## 16.2 containerd-shim-runsc-v1 的实现

containerd 是当前 Kubernetes 最主要的容器运行时。gVisor 通过 containerd shim v2 API 与 containerd 进行通信，对应的实现位于 `shim/` 目录下。

shim v2 协议定义了一组 gRPC 接口，shim 进程作为容器的直接管理者，负责将 containerd 的高层请求转化为对 runsc 的调用。`shim/service.go` 是核心入口，实现了 `TaskService` 接口：

```go
// shim/service.go
type service struct {
    mu          sync.Mutex
    id          string
    sandboxes   map[string]*sandbox
    containers  map[string]*container
    events      chan interface{}
}
```

为什么需要 shim 这一中间层？这涉及到容器运行时的架构演进。在 containerd shim v1 时代，每个容器对应一个 shim 进程，由 shim 负责处理容器的 stdio 和退出状态。shim v2 引入了更高效的模型——一个 shim 进程可以管理整个 Pod 中的多个容器。对于 gVisor 来说，这与其 Sandbox 模型天然契合：一个 Sandbox 进程（Sentry）承载 Pod 中的所有容器。

shim 的启动流程如下：

1. containerd 通过 `containerd-shim-runsc-v1 start` 命令启动 shim 进程
2. shim 创建 Unix 域 socket 并开始监听 gRPC 请求
3. 当收到 `Create` 请求时，shim 调用 `runsc create` 创建沙箱
4. `Start` 请求触发 `runsc start`，沙箱开始执行用户进程
5. shim 持续监控沙箱状态，转发事件给 containerd

这个设计使得 containerd 无需了解 gVisor 的内部细节，只需通过标准接口进行交互。

## 16.3 Docker 集成

Docker 通过 `--runtime` 参数支持自定义运行时。要在 Docker 中使用 gVisor，需要在 Docker daemon 的配置文件 `/etc/docker/daemon.json` 中注册 runsc：

```json
{
    "runtimes": {
        "runsc": {
            "path": "/usr/local/bin/runsc",
            "runtimeArgs": [
                "--platform=systrap",
                "--network=sandbox"
            ]
        }
    }
}
```

注册完成后，用户可以通过 `docker run --runtime=runsc` 来启动受 gVisor 保护的容器。这种集成方式的优雅之处在于完全不需要修改 Docker 本身的代码——运行时切换是 Docker 原生支持的功能。

从 Docker 的角度看，runsc 和 runc 没有本质区别，都是实现了 OCI 规范的可执行文件。Docker 调用 runsc 时传递的参数包括容器 bundle 路径（包含 `config.json` 和 rootfs）、容器 ID 等标准信息。runsc 解析这些参数后，启动 Sentry 进程创建沙箱环境。

值得注意的是，Docker 的 `--runtime` 参数对应的是底层运行时（low-level runtime），而 containerd 作为高层运行时（high-level runtime）负责镜像管理、存储等功能。这种分层架构意味着切换到 gVisor 不会影响镜像拉取、存储管理等功能。

## 16.4 Kubernetes RuntimeClass 与 Pod 级别沙箱

Kubernetes 1.12 引入了 RuntimeClass 资源，允许用户为不同的 Pod 指定不同的运行时。这是 gVisor 在 Kubernetes 环境中最重要的集成点。

RuntimeClass 的定义非常简洁：

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: gvisor
handler: runsc
```

Pod 通过 `runtimeClassName` 字段引用 RuntimeClass：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: secure-pod
spec:
  runtimeClassName: gvisor
  containers:
  - name: app
    image: nginx
```

为什么在 Pod 级别而非容器级别进行沙箱隔离？这个设计决策反映了安全边界的粒度考量。在 Kubernetes 中，同一 Pod 内的容器共享网络命名空间、存储卷，甚至可以通过 `shareProcessNamespace` 共享 PID 命名空间。如果只对 Pod 中的部分容器使用沙箱，那么未沙箱化的容器可能成为攻击者绕过防护的跳板。因此，Pod 级别的沙箱是唯一合理的安全边界。

在 gVisor 的实现中，一个 Pod 对应一个 Sandbox 进程。Pod 中的所有容器运行在同一个 Sentry 实例中，共享内核资源。这不仅简化了实现，也与 Kubernetes 的 Pod 语义保持一致。

## 16.5 多容器 Pod 支持

多容器 Pod 是 Kubernetes 的核心概念之一，gVisor 对此提供了完整支持。相关实现位于 `runsc/sandbox/sandbox.go` 和 `runsc/container/container.go` 中。

当 Pod 中有多个容器时，处理流程如下：

1. 第一个容器（通常是 pause 容器或 init 容器）触发 Sandbox 的创建
2. 后续容器通过 `runsc exec` 或新的 `Create` 调用加入已有的 Sandbox
3. 所有容器共享同一个 Sentry 进程的内核服务

```go
// runsc/container/container.go
func (c *Container) Start(conf *config.Config) error {
    if c.Sandbox != nil {
        // 加入已有的 sandbox
        return c.Sandbox.StartContainer(c.Spec, conf, c.ID)
    }
    // 创建新的 sandbox
    return c.createSandbox(conf)
}
```

多容器支持的关键挑战在于资源隔离与共享的平衡。虽然所有容器运行在同一个 Sentry 中，但每个容器仍然维护独立的文件系统视图、进程树和资源限制。Sentry 内部通过 `kernel.Task` 和 `kernel.ThreadGroup` 来区分不同容器的进程，通过 `vfs.MountNamespace` 来隔离文件系统视图。

## 16.6 GKE Sandbox 生产实践

Google Kubernetes Engine（GKE）Sandbox 是 gVisor 最大规模的生产级部署。GKE Sandbox 以托管服务的形式提供 gVisor 保护，用户只需在节点池创建时启用沙箱功能，无需关心底层配置。

GKE Sandbox 的架构在开源 gVisor 的基础上做了若干增强：

- **自动更新**：GKE 负责 gVisor 版本的滚动更新，确保安全补丁的及时应用
- **节点级隔离**：沙箱节点池与普通节点池分离，避免资源竞争
- **监控集成**：与 Cloud Monitoring 和 Cloud Logging 深度集成
- **性能优化**：针对 GCE 虚拟机环境的特定优化（如 KVM 平台的优先使用）

在 GKE 中使用 Sandbox 非常简单：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: sandboxed-pod
spec:
  runtimeClassName: gvisor
  nodeSelector:
    sandbox.gke.io/runtime: gvisor
  containers:
  - name: app
    image: nginx
```

为什么 Google 选择将 gVisor 作为多租户隔离方案？传统的虚拟机隔离（如 Kata Containers）虽然提供了强隔离，但启动时间较长（秒级）、资源开销较大（每个 VM 需要独立的内核和内存）。gVisor 通过用户态内核实现了毫秒级启动和较低的内存开销，更适合 Kubernetes 这种需要快速调度和高密度部署的场景。

## 16.7 配置最佳实践

在生产环境中部署 gVisor，需要根据工作负载特性进行配置调优。以下是一些关键配置建议：

**平台选择**：在支持硬件虚拟化的环境中，优先使用 `systrap` 平台，它通过 `SIGSYS` 信号机制拦截系统调用，性能优于 `ptrace`。在嵌套虚拟化环境中（如云 VM），KVM 平台可能需要额外的配置。

**网络配置**：`--network=sandbox` 提供最强的隔离，所有网络数据包都经过 gVisor 的用户态网络栈（netstack）处理。如果网络性能是瓶颈，可以考虑 `--network=host` 模式，但这会削弱网络层面的隔离。`--num-network-channels` 可以增加网络处理的并行度。

**文件系统配置**：`--overlay` 选项在容器的根文件系统上添加 overlay 层，使得容器对文件的修改不会影响底层镜像。对于 I/O 密集型工作负载，`--file-access=exclusive` 提供更好的性能，因为 Sentry 可以对文件进行更积极的缓存。

**调试配置**：生产环境建议关闭 `--strace` 和 `--debug`，它们会带来显著的性能开销。但在排查问题时，这些工具是不可或缺的利器。

配置的传递路径值得理解：用户在 `/etc/containerd/config.toml` 或 Docker daemon 配置中指定 runsc 的参数，这些参数通过 shim 传递给 runsc 进程，最终影响 Sentry 的行为。这种层层传递的机制虽然增加了配置的复杂性，但保证了与容器生态的标准集成方式一致。

## 本章小结

本章详细分析了 gVisor 与容器生态系统的集成架构。通过实现 OCI 运行时规范，gVisor 以 `runsc` 的形式无缝接入 Docker 和 containerd。`containerd-shim-runsc-v1` 作为 shim v2 的实现，将 containerd 的容器管理请求转化为对 gVisor Sandbox 的操作。Kubernetes 的 RuntimeClass 机制提供了 Pod 级别的运行时选择能力，而 GKE Sandbox 则展示了 gVisor 在大规模生产环境中的成熟应用。理解这些集成层次，对于正确部署和调优 gVisor 至关重要。
