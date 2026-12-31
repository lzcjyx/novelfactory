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

## 同章 Prompt A/B 试跑

打开有细纲或节拍的书，在 **工厂与设置 → Prompt 模板库与题材预设 → 正文执笔作家** 点击 **同章 A/B 试跑**。可以选择编辑区草稿（包括尚未保存的改动）、本书生效版或两种不同的题材预设。

1. **预览与估价**：在本地组装一次章节上下文，使用本地全文检索，不请求模型、向量服务或精排服务。预估按两组输入和各自输出上限计算，未配置单价不代表免费。
2. **确认并试跑两次**：向已保存的写手主模型并行发送两份请求，沿用相同的思考与采样设置。每侧只生成一稿，不自动扩写、重试或切换备用模型。可随时取消，已经发出的请求仍可能计费。
3. **并排阅读或查看正文差异**：比较字数、句长、对话占比、禁词与用量。试稿不写入章节或记忆，也不进入批跑队列。只有点击 **采纳为本书模板** 才会新增本书写手模板版本；不会覆盖全局预设或其他角色。离开面板后试稿不保留。

## 本书明文镜像（可选）

打开一本书，在 **工厂与设置 → 本地存储与默认保存路径 → 本书明文镜像** 选择本地父目录。应用会新建独立的 `ANF-书名-随机后缀` 文件夹，适合 Git 或 Obsidian。建议使用 NTFS 本地磁盘，避免目录联接和自动上传的共享位置。

- `outline.md` 链接到 `chapters/*.md`；`book.json` 和 `codex/*.json` 保存书籍信息、世界规则、分卷、角色、词条、伏笔、时间线和道具。镜像不含数据库、版本历史、头像二进制或供应商凭据。
- 手动保存或批跑定稿后自动合并短时间内的变更，只写变化的文件。改名或移除的旧章节若未被外部修改，会移入 `history/`。点击 **立即同步** 可逐文件核对。
- **单向导出**：外部编辑不会写回 SQLite。遇到冲突请先另存外部改动，再恢复原文件并同步，或解绑后另建镜像。解绑保留现有文件。此功能不自动提交 Git、不启用 WebDAV，也不替代 `.anfbook` 备份。

## 导出与打包说明

- 支持导出整书、单卷或按卷拆包（`.zip` 清单 + 单卷文件）的 Markdown、TXT 与 EPUB 3 电子书（内置体裁配色 PNG 封面与自定义封面上传、分卷扉页及 `nav.xhtml` / `toc.ncx` 嵌套目录）。
- 打包产物默认输出至 `release/`，不会纳入 Git 版本控制；本地数据与加密密钥存放在系统 `%APPDATA%` 目录下，可通过 `NOVEL_FACTORY_USER_DATA_DIR` 环境变量覆盖。
