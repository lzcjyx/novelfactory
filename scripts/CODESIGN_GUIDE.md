# Windows 代码签名接入指南（Azure Trusted Signing / SignPath / 商业 PFX）

AI 小说工厂（Windows x64）已内置：
- 本地自签开发脚本：`scripts/setup-codesign.ps1` + `scripts/build-win-signed.ps1`
- 云端 CI 签名工作流：`.github/workflows/release-win.yml`（支持自动按 Secret 优先级切换：**商业 PFX → Azure Trusted Signing → SignPath Foundation → 未签名预览**）

> 本地自签证书仅用于验证签名流水线与本地安装测试，外发至其他 Windows 机器时仍会触发 SmartScreen “未知发布者” 提示。以下三种方式均可彻底消除该提示。

---

## 方案 A（推荐）：Azure Trusted Signing（云端 HSM，无需落地私钥）

1. **开通与身份验证**
   - 在 Azure Portal 创建 **Trusted Signing** 账户（区域例如 `East US` 或 `West Europe`）。
   - 完成 **Identity Validation**（支持个人开发者或企业主体）。
   - 创建 **Certificate Profile**（类型选 `Public Trust`）。
2. **创建 GitHub OIDC 联邦凭据（或 Service Principal）**
   - 在 Microsoft Entra ID 创建 App Registration，赋予该 Trusted Signing 账户的 **Trusted Signing Certificate Profile Signer** RBAC 角色。
   - 在 App Registration → Certificates & secrets → Federated credentials 中绑定仓库 `lzcjyx/novelfactory`。
3. **在 GitHub 仓库 Settings → Secrets and variables → Actions 添加以下 Secret**
   - `AZURE_TENANT_ID`
   - `AZURE_SUBSCRIPTION_ID`
   - `AZURE_CLIENT_ID`
   - `AZURE_TRUSTED_SIGNING_ENDPOINT`（如 `https://eus.codesigning.azure.net`）
   - `AZURE_TRUSTED_SIGNING_ACCOUNT`
   - `AZURE_TRUSTED_SIGNING_PROFILE`
   - `AZURE_CLIENT_SECRET`（如使用 Client Secret 模式；纯 OIDC 模式可留空）
4. **触发签名构建**
   - 推送标签 `v0.x.y` 或在 Actions 页面手动触发 `Release Windows (Signed)`。
   - 工作流会自动执行 `azure/artifact-signing-action@v2.0.0`（原 `azure/trusted-signing-action`）对 `release/*.exe` 进行 SHA256 + `http://timestamp.acs.microsoft.com` 时间戳签名，并生成 `SHA256SUMS.txt` 与签名校验摘要。

---

## 方案 B（开源免费）：SignPath Foundation

若项目决定以 OSI 批准的开源协议公开发布，可申请 [SignPath Foundation](https://signpath.org/) 免费代码签名：

1. 在 SignPath 官网提交项目申请，绑定 GitHub 仓库 `lzcjyx/novelfactory` 与受信任构建工作流 `.github/workflows/release-win.yml`。
2. 在 SignPath 创建 Project 与 Signing Policy（例如 `release-signing`）。
3. 在 GitHub Secrets 添加：
   - `SIGNPATH_API_TOKEN`
   - `SIGNPATH_PROJECT_SLUG`
   - `SIGNPATH_SIGNING_POLICY_SLUG`
4. 审核通过后，在 `.github/workflows/release-win.yml` 的 artifact 上传步骤后接入 `signpath/github-action-submit-signing-request@v1` 即可自动提交审核并签发正式安装包。

---

## 方案 C（传统本地/CI）：商业 OV / EV `.pfx`

无需修改任何源码或 `electron-builder.yml`，直接注入环境变量即可：

```powershell
$env:WIN_CSC_LINK = "C:\secure\your-company-ov-ev.pfx"
$env:WIN_CSC_KEY_PASSWORD = "<你的证书密码>"
npm run dist:win:signed
```

或在 GitHub Secrets 中配置 `WIN_CSC_LINK`（Base64 或路径）与 `WIN_CSC_KEY_PASSWORD`，`.github/workflows/release-win.yml` 会优先使用商业 PFX 完成签名。

> **安全提醒**：切勿将 `.pfx`、`.p12`、`.pem`、`.key`、`signing.local.env` 或任何 API Key 提交到 Git 仓库。
