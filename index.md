---
layout: home

hero:
  name: gVisor 源码解析
  text: Go 实现的用户空间沙盒
  tagline: Google 开源的容器应用内核——深度剖析
  image:
    src: /logo.png
    alt: gVisor
  actions:
    - theme: brand
      text: 开始阅读
      link: /chapters/01-overview
    - theme: alt
      text: GitHub
      link: https://github.com/google/gvisor

features:
  - icon:
      src: /icons/kernel.svg
    title: 应用内核
    details: 在用户空间实现 Linux 内核接口，为容器提供独立的系统调用处理层，不依赖宿主内核直接服务应用
  - icon:
      src: /icons/golang.svg
    title: Go 实现
    details: 使用内存安全的 Go 语言编写，从源头降低内存损坏类漏洞的风险，兼顾性能与安全
  - icon:
      src: /icons/oci.svg
    title: OCI 兼容
    details: 通过 runsc 运行时无缝对接 Docker 和 Kubernetes，无需修改应用即可获得沙盒级别的安全隔离
  - icon:
      src: /icons/shield.svg
    title: 深度隔离
    details: 多层安全边界——用户空间内核 + seccomp 过滤 + 有限的宿主系统调用，显著缩减攻击面
---
