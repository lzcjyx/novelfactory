# AI小说工厂 (AI Novel Factory)

面向 Windows 平台的本地优先长篇小说创作桌面工作台，支持多阶段剧情规划、双层角色卡（兼容 SillyTavern Character Card V2 PNG/JSON）、混合记忆检索及主流模型 API 接入（DeepSeek、Google Gemini 及 OpenAI 兼容接口）。

## 技术栈

- **桌面壳与构建**：Electron + `electron-vite` + TypeScript
- **前端界面**：React 19 + Tailwind CSS v4 + Zustand
- **协议校验与测试**：Zod + Vitest

## 目录结构

```text
src/
├── shared/        # 前后端共享 Zod 契约、类型定义与体裁预设
├── main/          # Electron 主进程（ipc / app / domain / infra 分层）
├── preload/       # contextBridge 最小安全暴露层
└── renderer/      # React 前端工作台（architect / studio / codex / factory）
tests/             # unit / integration / e2e 自动化测试
```

## 快速开始

```bash
# 安装依赖
npm install

# 启动本地开发环境
npm run dev

# 类型检查
npm run typecheck

# 运行测试
npm test

# Electron 端到端冒烟测试（先构建）
npm run build
npm run test:e2e

# Windows 打包（NSIS 安装包 + Portable 免安装版）
npm run dist:win
```

## 导出与打包说明

- 支持导出整书、单卷或按卷拆包（`.zip` 清单 + 单卷文件）的 Markdown、TXT 与 EPUB 3 电子书（内置体裁配色 PNG 封面与自定义封面上传、分卷扉页及 `nav.xhtml` / `toc.ncx` 嵌套目录）。
- 打包产物默认输出至 `release/`，不会纳入 Git 版本控制；本地数据与加密密钥存放在系统 `%APPDATA%` 目录下，可通过 `NOVEL_FACTORY_USER_DATA_DIR` 环境变量覆盖。
