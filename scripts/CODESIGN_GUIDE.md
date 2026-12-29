# Windows 代码签名切换指南（消除 SmartScreen 警告）

AI 小说工厂（Windows x64）当前已内置本地自签开发证书脚本（`scripts/setup-codesign.ps1`）与签名打包脚本（`scripts/build-win-signed.ps1`）。本地自签证书仅用于验证签名流水线与本地安装测试，外发给其他用户时仍会触发 Windows SmartScreen “未知发布者” 提示。

## 切换为商业签名证书（OV / EV `.pfx`）

无需修改任何源码或 `electron-builder.yml`，只需在打包机器环境变量中注入商业证书路径与密码：

```powershell
$env:WIN_CSC_LINK = "C:\secure\your-company-ov-ev.pfx"
$env:WIN_CSC_KEY_PASSWORD = "<你的证书密码>"
npm run dist:win:signed
```

或使用通用变量 `CSC_LINK` / `CSC_KEY_PASSWORD`。`scripts/build-win-signed.ps1` 会优先读取环境变量中的商业证书，打包后自动调用 `Get-AuthenticodeSignature` 输出签名状态（商业有效证书应返回 `Status=Valid`）。

## 备选方案

- **Azure Trusted Signing**：适合按月订阅的个人或团队开发者，支持云端 HSM 签名且可配合 GitHub Actions CI 无落地私钥自动签发。
- **SignPath Foundation**：若未来将项目以 OSI 开源协议公开发布，可申请免费开源代码签名。

> **安全提醒**：切勿将 `.pfx`、`.p12`、`.pem`、`.key` 或 `signing.local.env` 提交到 Git 仓库（已在 `.gitignore` 中排除）。
