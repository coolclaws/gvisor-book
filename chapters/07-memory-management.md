# 第 7 章 内存管理

> "内存管理的艺术在于，让每个程序都以为自己拥有无限的、连续的内存空间，而实际上它们共享着有限的物理资源。"
> —— Andrew S. Tanenbaum,《Modern Operating Systems》

内存管理是操作系统内核中最复杂的子系统之一。对于 gVisor 而言，挑战更加独特：它必须在用户态实现完整的虚拟内存管理语义，同时与底层平台（KVM 或 ptrace）协作来实现真正的地址空间隔离。本章将剖析 gVisor 的 MemoryManager、VMA 管理、缺页处理、mmap/munmap 实现以及 copy-on-write 机制，揭示其如何在安全性和兼容性之间取得平衡。

## 7.1 MemoryManager：地址空间的核心

`MemoryManager` 是 gVisor 内存管理的核心结构体，定义在 `pkg/sentry/mm/mm.go` 中。每个 MemoryManager 代表一个独立的虚拟地址空间，类似于 Linux 内核中的 `mm_struct`。当通过 `fork` 创建新进程时，会复制 MemoryManager；当通过带 `CLONE_VM` 的 `clone` 创建线程时，多个 Task 共享同一个 MemoryManager。

MemoryManager 的核心字段包括：

- **`vmas`**：一个有序的区间集合（gap-buffer 数据结构），存储所有虚拟内存区域（VMA）。
- **`pmas`**：物理内存区域映射，记录虚拟地址到平台内存的映射关系。
- **`as`**：指向平台提供的 `AddressSpace` 接口，用于实际的页表操作。
- **`brk`**：堆的当前边界，用于实现 `brk/sbrk` 系统调用。
- **`argv` / `envv`**：记录程序参数和环境变量在内存中的位置。

MemoryManager 使用一把读写锁（`mappingMu`）保护 VMA 集合，另一把锁（`activeMu`）保护与平台 AddressSpace 的交互。这种双锁设计是经过深思熟虑的。

### 为什么这么设计

双锁分离是 gVisor 内存管理的一个关键设计。`mappingMu` 保护的是 Sentry 层面的元数据（VMA 的添加、删除、属性修改），而 `activeMu` 保护的是平台层面的映射状态（页表项的安装和移除）。将两者分离的原因是：VMA 操作（如 `mmap`）需要较长时间持锁，而缺页处理路径只需要读取 VMA 信息然后操作页表，如果共用一把锁会导致缺页处理被 `mmap` 阻塞，严重影响性能。

## 7.2 AddressSpace 接口

`AddressSpace` 接口定义在 `pkg/sentry/platform/platform.go` 中，是 Sentry 内存管理与底层平台之间的抽象层。不同的平台（KVM、ptrace）提供不同的 AddressSpace 实现：

```go
type AddressSpace interface {
    MapFile(addr hostarch.Addr, f File, fr FileRange, at hostarch.AccessType, ...) error
    Unmap(addr hostarch.Addr, length uint64)
    Release()
    // ...
}
```

对于 **KVM 平台**，AddressSpace 直接操作 EPT（Extended Page Table）或影子页表，将客户虚拟地址映射到宿主物理内存。对于 **ptrace 平台**，AddressSpace 通过在被追踪进程的地址空间中建立映射来实现（使用宿主内核的 `mmap`）。

### 为什么这么设计

AddressSpace 的抽象使得 MemoryManager 完全不需要了解底层平台的细节。无论是在 KVM 模式下操作硬件页表，还是在 ptrace 模式下借助宿主内核，MemoryManager 的逻辑都是一致的。这种解耦不仅降低了代码复杂度，还使得新增平台支持（如实验性的 systrap 平台）成为可能而不需要修改核心内存管理代码。

## 7.3 虚拟内存区域（VMA）

VMA 定义在 `pkg/sentry/mm/vma.go` 中，描述了一段连续虚拟地址范围的属性。每个 VMA 包含：

- **地址范围**：起始和结束地址。
- **访问权限**：读、写、执行权限。
- **映射类型**：私有映射（`MAP_PRIVATE`）或共享映射（`MAP_SHARED`）。
- **Mappable 引用**：如果是文件映射，指向对应的 `Mappable` 对象（如文件的 inode）。
- **偏移量**：在文件中的起始偏移。

gVisor 使用自定义的 segment set 数据结构来管理 VMA，这个数据结构在 `pkg/sentry/mm/` 目录中通过代码生成产生。它本质上是一个基于 gap-buffer 的有序区间集合，支持高效的插入、删除、查找和合并操作。

当相邻的 VMA 具有兼容的属性时，它们会被自动合并。这种合并策略减少了 VMA 的数量，降低了查找开销。合并判断的逻辑在 `vma.go` 的 `vmaCanMerge` 系列函数中实现。

### 为什么这么设计

使用代码生成的 segment set 而非通用的红黑树（Linux 内核在较早版本中使用红黑树管理 VMA），是因为 gVisor 需要频繁进行区间操作——查找包含某地址的 VMA、分割 VMA、合并相邻 VMA。专用的区间数据结构在这些操作上比通用容器更高效，且类型安全（通过代码生成消除了 `interface{}` 的开销）。

## 7.4 缺页处理

当 Task 访问一个尚未建立物理映射的虚拟地址时，平台会触发缺页异常。在 KVM 模式下，这是一个 VM exit 事件；在 ptrace 模式下，这是一个 SIGSEGV 信号。

缺页处理的核心路径在 `pkg/sentry/mm/syscalls.go` 和 `pkg/sentry/mm/pma.go` 中：

1. **查找 VMA**：根据缺页地址在 VMA 集合中查找对应的 VMA。如果找不到，这是一个真正的段错误，向 Task 发送 `SIGSEGV`。
2. **权限检查**：验证访问类型（读/写/执行）是否与 VMA 的权限兼容。
3. **获取物理内存**：如果是文件映射，通过 `Mappable.Translate()` 方法获取文件内容对应的物理内存区域。如果是匿名映射，分配新的零页。
4. **建立 PMA**：创建物理内存区域（PMA）记录，记录虚拟地址到物理内存的映射。
5. **安装页表项**：调用 `AddressSpace.MapFile()` 在平台页表中建立映射。

PMA（Physical Memory Area）定义在 `pkg/sentry/mm/pma.go` 中。与 VMA 是虚拟地址空间的视图不同，PMA 记录的是实际的物理内存分配情况。一个 VMA 可能对应多个 PMA（例如部分页面已加载，部分尚未加载）。

### 为什么这么设计

将 VMA 和 PMA 分离是 gVisor 内存管理的一个重要设计决策。VMA 描述的是"应该是什么样"，PMA 描述的是"实际是什么样"。这种分离使得延迟分配（lazy allocation）自然而然：创建 VMA 时不需要立即分配物理内存，只有在实际访问时才通过缺页处理建立 PMA。这与 Linux 内核的 `vm_area_struct` 和页表项的关系类似，但 gVisor 通过显式的 PMA 结构体使这一关系更加清晰。

## 7.5 mmap 与 munmap

`mmap` 系统调用的实现在 `pkg/sentry/mm/syscalls.go` 的 `MMap` 方法中。其核心流程：

1. **参数验证**：检查对齐、大小、flag 合法性。
2. **地址选择**：如果未指定 `MAP_FIXED`，使用 `findAvailableLocked` 在地址空间中寻找足够大的空闲区间。地址选择策略支持自顶向下和自底向上两种模式，模拟 Linux 的行为。
3. **创建 VMA**：在选定的地址范围创建新的 VMA，记录映射属性。
4. **处理冲突**：如果使用 `MAP_FIXED`，需要先 unmap 重叠区域的现有映射。

`munmap` 的实现相对简单：找到与目标范围重叠的所有 VMA，将它们分割（如果部分重叠）或删除（如果完全覆盖），然后移除对应的 PMA 并更新平台页表。

特别值得注意的是 `mprotect` 的实现（同样在 `syscalls.go` 中）。它可能需要分割 VMA——例如，一个 RW 的 VMA 中间部分被修改为 RO，需要分裂为三个 VMA。这种分割操作是 segment set 数据结构需要高效支持的关键操作之一。

## 7.6 Copy-on-Write

Copy-on-Write（COW）是 `fork` 高效实现的关键。当 `fork` 创建新进程时，gVisor 不会立即复制父进程的所有内存页面，而是让父子进程共享同一份物理内存，并将所有可写页面标记为只读。

COW 的实现涉及 `pkg/sentry/mm/pma.go` 中的引用计数机制。具体而言：

1. **fork 时**：`MemoryManager.Fork()` 方法遍历所有 PMA，增加底层物理内存的引用计数，并将父子双方的可写 PMA 都标记为需要 COW。
2. **写入时**：当 Task 尝试写入一个 COW 页面时触发缺页。缺页处理器发现该 PMA 是 COW 状态，便分配一个新的物理页面，将原页面内容复制过来，然后用新页面替换 PMA 中的映射。
3. **引用计数归零**：当一个物理页面的最后一个引用被释放时，该页面回到可用池中。

### 为什么这么设计

COW 的实现方式与 Linux 内核类似，但 gVisor 通过在 PMA 层面而非页表层面管理 COW 状态，使得实现更加清晰。在 Linux 中，COW 状态编码在页表项的权限位中，需要配合 `vm_area_struct` 的原始权限来判断；在 gVisor 中，PMA 结构体显式记录了 COW 需求和引用计数信息，减少了隐式状态带来的 bug 风险。

## 7.7 内存记账

gVisor 实现了内存使用量的跟踪和限制，这对容器场景至关重要。内存记账的逻辑分布在 `pkg/sentry/mm/` 和 `pkg/sentry/usage/` 中。

主要跟踪的内存类型包括：

- **匿名内存**：通过 `mmap(MAP_ANONYMOUS)` 分配的内存。
- **文件映射内存**：通过 `mmap` 映射的文件页面。
- **栈内存**：Task 的用户态栈。
- **共享内存**：System V 或 POSIX 共享内存段。

MemoryManager 在创建和销毁 PMA 时更新记账信息。`RLIMIT_AS`（地址空间大小限制）在 `mmap` 时检查，确保总映射大小不超过限制。`RLIMIT_DATA`（数据段大小限制）约束堆的增长。

## 7.8 平台内存映射

不同平台对内存映射的实现方式截然不同。`pkg/sentry/platform/kvm/` 中，KVM 平台通过 `ioctl(KVM_SET_USER_MEMORY_REGION)` 将宿主内存映射到 guest 物理地址空间，然后通过 guest 页表将 guest 虚拟地址映射到 guest 物理地址。

在 `pkg/sentry/platform/ptrace/` 中，ptrace 平台使用一种巧妙的方案：它维护一个"stub"进程，通过 `ptrace` 控制该进程执行 `mmap` 系统调用，在 stub 进程的地址空间中建立映射。当 Task 需要执行用户态代码时，切换到 stub 进程的上下文中运行。

### 为什么这么设计

KVM 平台的性能更优，因为它利用了硬件虚拟化来实现地址空间隔离，缺页处理可以直接在 EPT 层面完成，无需陷入宿主内核。ptrace 平台的优势是不依赖硬件虚拟化支持，适用于嵌套虚拟化或不支持 KVM 的环境。gVisor 通过 AddressSpace 接口将这些差异完全封装，上层的 MemoryManager 代码无需关心底层平台的选择。

内存管理还需要处理一些棘手的边界情况。例如，`mremap` 需要移动 VMA 和 PMA 并更新页表，同时保持所有引用的一致性。`madvise(MADV_DONTNEED)` 需要释放指定范围的物理页面但保留 VMA。这些操作的实现散布在 `pkg/sentry/mm/syscalls.go` 中，每一个都需要正确处理锁的获取顺序和资源的生命周期。

## 本章小结

本章深入分析了 gVisor 的内存管理子系统。MemoryManager 作为地址空间的核心抽象，通过双锁设计分离了元数据管理和平台映射操作。VMA 和 PMA 的分离使得延迟分配和 COW 的实现更加清晰。AddressSpace 接口抽象了不同平台的内存映射差异，使得核心逻辑可以复用。缺页处理路径从 VMA 查找到 PMA 建立再到页表安装，形成了一条完整的内存管理管线。内存记账和资源限制确保了容器环境下的资源隔离。整个内存管理子系统的设计体现了 gVisor "在用户态重建内核"的核心理念，同时通过 Go 语言的结构化表达能力和代码生成技术，在清晰性和性能之间达到了良好的平衡。
