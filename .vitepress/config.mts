import { defineConfig } from 'vitepress'

export default defineConfig({
  title: 'gVisor 源码解析',
  description: 'Google 开源的容器应用内核——Go 实现的用户空间沙盒深度剖析',
  lang: 'zh-CN',
  lastUpdated: true,

  head: [
    ['link', { rel: 'icon', href: '/logo.png' }],
  ],

  themeConfig: {
    logo: '/logo.png',
    siteTitle: 'gVisor 源码解析',

    nav: [
      { text: '首页', link: '/' },
      { text: '开始阅读', link: '/chapters/01-overview' },
      { text: 'GitHub', link: 'https://github.com/google/gvisor' },
    ],

    sidebar: [
      {
        text: '第一部分：基础架构',
        items: [
          { text: '第1章 项目概览', link: '/chapters/01-overview' },
          { text: '第2章 Repo 结构与子系统划分', link: '/chapters/02-repo-structure' },
          { text: '第3章 Sentry：用户空间内核的核心', link: '/chapters/03-sentry' },
          { text: '第4章 系统调用拦截机制', link: '/chapters/04-syscall-interception' },
          { text: '第5章 runsc：OCI 兼容的容器运行时', link: '/chapters/05-runsc' },
        ],
      },
      {
        text: '第二部分：内核子系统',
        items: [
          { text: '第6章 进程模型', link: '/chapters/06-process-model' },
          { text: '第7章 内存管理', link: '/chapters/07-memory-management' },
          { text: '第8章 文件系统抽象层（VFS2）', link: '/chapters/08-vfs2' },
          { text: '第9章 网络栈（netstack）', link: '/chapters/09-netstack' },
          { text: '第10章 IPC 机制', link: '/chapters/10-ipc' },
          { text: '第11章 设备模型', link: '/chapters/11-device-model' },
        ],
      },
      {
        text: '第三部分：安全与平台',
        items: [
          { text: '第12章 安全边界与威胁模型', link: '/chapters/12-security-boundary' },
          { text: '第13章 seccomp 过滤器的应用', link: '/chapters/13-seccomp' },
          { text: '第14章 KVM 平台后端', link: '/chapters/14-kvm-platform' },
          { text: '第15章 ptrace 平台后端', link: '/chapters/15-ptrace-platform' },
        ],
      },
      {
        text: '第四部分：生态与实践',
        items: [
          { text: '第16章 容器运行时集成', link: '/chapters/16-runtime-integration' },
          { text: '第17章 性能特征与系统调用开销', link: '/chapters/17-performance' },
          { text: '第18章 可观测性', link: '/chapters/18-observability' },
          { text: '第19章 兼容性测试框架', link: '/chapters/19-compatibility-testing' },
          { text: '第20章 内存安全', link: '/chapters/20-memory-safety' },
          { text: '第21章 与 Kata Containers 的对比', link: '/chapters/21-kata-comparison' },
          { text: '第22章 生产环境最佳实践', link: '/chapters/22-production-best-practices' },
        ],
      },
      {
        text: '附录',
        items: [
          { text: '附录A 推荐阅读路径', link: '/chapters/appendix-a' },
          { text: '附录B 系统调用兼容性速查', link: '/chapters/appendix-b' },
          { text: '附录C 名词解释', link: '/chapters/appendix-c' },
        ],
      },
    ],

    outline: {
      level: [2, 3],
      label: '本页目录',
    },

    docFooter: {
      prev: '上一章',
      next: '下一章',
    },

    lastUpdated: {
      text: '最后更新于',
    },

    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索', buttonAriaLabel: '搜索' },
          modal: {
            noResultsText: '没有找到结果',
            resetButtonTitle: '清除查询',
            footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' },
          },
        },
      },
    },

    socialLinks: [
      { icon: 'github', link: 'https://github.com/google/gvisor' },
    ],

    footer: {
      message: '基于 gVisor 开源项目的源码解析',
      copyright: 'Copyright © 2024-present',
    },
  },
})
