<p align="center">
  <img src="build/icons/icon.png" alt="Photos App Logo" width="84" />
</p>

<h1 align="center">相册（Photos App）</h1>

<p align="center">
  <strong>本地优先 · 隐私零上传的跨端智能相册软件</strong><br/>
  Windows 桌面端 · 内置双栈安全网页端（HTTP/HTTPS） · Android 64 位原生客户端
</p>

<p align="center">
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/License-GPL--3.0--or--later-2ea44f.svg" /></a>
  <a href="https://github.com/linyingfeng/photos-app/releases/tag/v1.0.0"><img alt="Release" src="https://img.shields.io/badge/Release-v1.0.0-2f80ed.svg" /></a>
  <img alt="Platform" src="https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Web%20%7C%20Android%20arm64-6366f1.svg" />
  <img alt="Privacy" src="https://img.shields.io/badge/Privacy-Local--First%20%26%20Zero--Upload-0ea5e9.svg" />
</p>

<p align="center">
  <img src="docs/screenshots/cover.jpg" alt="Photos App Cover Showcase" width="100%" />
</p>

> 完整 16 页图文使用手册 PPT：可在 [GitHub Releases](https://github.com/linyingfeng/photos-app/releases/tag/v1.0.0) 直接下载 `photos-app-1.0.0-user-guide.pptx`（全部截图均使用 AI 合成示例图，不含任何个人隐私信息）。

---

## 核心特性

| 模块 | 主要能力 |
| --- | --- |
| **图库与多视图** | **自由 / 紧凑 / 网格**三视图自由切换，支持**亮白 / OLED 纯黑 / 跟随 Windows 系统**三套主题，各页面独立记忆排序与视图大小 |
| **回忆（那年今日）** | 自动聚合历年今日及近一个月内的照片/视频（兼容闰年），幻灯片时长跟随设置自动播放 |
| **大图灯箱与视频** | 原图秒开、点击左右 1/3 或拖拽切图、双击/滚轮缩放、中部下拉平滑收起；**鼠标悬停人脸显示白框与姓名**；HDR 视频准确 SDR 缩略图、Live 动态照片自动播放、视频截帧设封面、全局音量记忆 |
| **本地离线 AI（可选分离）** | 基于 ONNX Runtime + DirectML（NVIDIA / AMD / Intel 独显与核显加速）：**人脸聚类与头像居中裁剪**、**186 类中文零样本场景识别**（Chinese-CLIP ViT-H/14）、**自然语言与语义混合搜索**；模型包与安装包彻底分离，升级覆盖自动保留 |
| **文件夹 / 相册 / 标签** | 真实目录扁平浏览与 1–4 图拼图滚动设封面；虚拟相册、收藏、标签均仅建立映射，移入回收站不删原文件，清空/彻底删除才删盘 |
| **地点、地图与足迹** | 离线高精度城市/国家边界归属判别；在线 3D 地图支持腾讯 / 高德 / 百度三源（需用户自备 Key/AK）；中国城市与世界国家足迹点亮 |
| **安全双栈网页端** | 默认关闭，支持 HTTP (`27182`) / HTTPS (`27183`) 与 IPv4 / IPv6 双栈；**Argon2id 强密码 + 离线 TOTP 二次验证 + IP/域名白名单 + 公网开关**；`settings.yml` 热同步 |
| **手机网页专属适配** | 紧凑视图、双指捏合全局缩放、左右边缘滑动返回（MD3 过渡动画）、独立「更多」页、**底部导航栏拖拽排序（1–4 项）**、下滑隐藏搜索、移动端视频按需降分辨率实时硬解转码（`原生/4K/2K/1080P/720P/480P/360P`） |
| **Android 64 位客户端** | `arm64-v8a`（API 26–35），Material Design 3，仅允许 HTTPS 并支持自签证书 SHA-256 指纹核对绑定、多账号快速切换、正式 RSA-4096 签名支持覆盖升级 |
| **百万级性能优化** | 超过 25,000 项自动切换流式 NDJSON 存储，Int8 量化向量 + Top-K 最小堆检索，无独显核显 PC 亦可流畅浏览与管理 |

---

## 界面预览（全部为合成示例图）

<table>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/gallery-oled.jpg" alt="OLED 黑暗模式" />
      <p align="center"><sub>OLED 纯黑模式 · 自由视图与侧栏磁盘状态</sub></p>
    </td>
    <td width="50%">
      <img src="docs/screenshots/memories.jpg" alt="回忆 那年今日" />
      <p align="center"><sub>回忆（那年今日）· 自动聚合历年同期影像</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/lightbox-face-exif.jpg" alt="灯箱人脸框悬停与 EXIF" />
      <p align="center"><sub>大图灯箱 · 人脸白框悬停识别与 EXIF 详情面板</sub></p>
    </td>
    <td width="50%">
      <img src="docs/screenshots/mobile-showcase.jpg" alt="手机网页端适配" />
      <p align="center"><sub>手机网页端 · 紧凑图库 / 独立更多页 / 导航拖拽排序 / 手势灯箱</sub></p>
    </td>
  </tr>
</table>

---

## 下载与快速开始

请前往 [Releases v1.0.0](https://github.com/linyingfeng/photos-app/releases/tag/v1.0.0) 下载对应文件：

| 文件名 | 体积（约） | 说明 |
| --- | ---: | --- |
| `photos-app-1.0.0-win-x64-setup.exe` | 150.7 MB | Windows 10/11 64 位安装版（支持自定义路径，升级自动保留模型） |
| `photos-app-1.0.0-win-x64-portable.zip` | 212.2 MB | Windows 10/11 64 位绿色解压版（不含模型） |
| `photos-app-1.0.0-android-arm64.apk` | 5.7 MB | Android 8.0+ 64 位正式签名安装包（`arm64-v8a`） |
| `photos-app-1.0.0-user-guide.pptx` | 32.6 MB | 16 页图文使用手册 PPT（全部脱敏示例图） |
| `photos-app-models-face-1.0.0.zip` | 266.0 MB | 可选：人脸识别模型包（⚠️ 仅限个人学习/非商业学术研究） |
| `photos-app-models-scene-1.0.0.zip` | 1002.2 MB | 可选：场景识别模型包（Chinese-CLIP ViT-H/14） |
| `SHA256SUMS.txt` | < 10 KB | 全部发布文件的 SHA-256 完整性校验清单 |

### 使用步骤
1. **桌面端**：运行安装版或解压绿色版双击 `相册.exe`，在左下角点击「`+ 添加文件夹`」添加本地照片/视频目录。
2. **可选导入 AI 模型**（仅电脑客户端 / PC 网页端支持）：打开「`设置 -> AI 智能识别`」分别导入人脸/场景模型包 ZIP，导入后原压缩包可删除。未导入模型时仍可正常使用图库、回忆、文件夹、相册、地点、标签、视频与收藏。
3. **开启网页模式 / 连接安卓端**：进入「`设置 -> 网页模式`」，设置强密码（≥8 位且含大小写/数字/符号至少 3 类）、可选绑定 TOTP 二次验证码并打开开关；安卓端填写电脑域名/IP 与 HTTPS 端口（默认 `27183`）即可安全连接。
4. **校验下载文件完整性（PowerShell）**：
   ```powershell
   Get-FileHash photos-app-1.0.0-win-x64-setup.exe -Algorithm SHA256
   ```
   与 Release 中的 `SHA256SUMS.txt` 比对一致即可。

---

## 配置示例（`settings.yml`）

配置文件自动生成于 `%APPDATA%\photos-app\settings.yml`，修改后重启生效；界面修改即时生效并自动回写：

```yaml
theme: system                # light / dark / system
view: timeline               # timeline(紧凑) / grid(网格) / mosaic(自由)
density: 3                   # 1（最大）~ 5（最小）
perfMode: performance        # performance / balanced / powersave
autoLaunch: false
startMinimized: false
videoAutoplay: true
slideshowInterval: 3
mapProvider: amap            # tencent / amap / baidu
tmapKey: ""                  # 自行前往开放平台申请
amapKey: ""
baiduKey: ""
webEnabled: false
webPort: 27182               # HTTP
webHttpsPort: 27183          # HTTPS
webAllowPublic: false
webWhitelist:
  - 127.0.0.1
  - ::1
  - 192.168.1.0/24
```

---

## 从源码编译

### Windows 桌面端（Node.js 20+）
```bash
npm install
npm start          # 开发模式启动
npm run dist       # 打包 Windows 安装版与绿色目录（自动保留便携模型）
```

### Android 64 位客户端（JDK 17 / Android SDK 35 / Gradle 8.10.2）
在 `android-app/` 下新建本地 `local.properties`（已被 `.gitignore` 排除，切勿提交）：
```properties
sdk.dir=/path/to/Android/Sdk
```
然后执行：
```bash
cd android-app
gradle assembleRelease --no-daemon
```
如需使用正式签名构建，请通过环境变量 `PHOTOS_SIGNING_PROPS` 指向本地 `keystore.properties` 文件（切勿上传 `.jks` 与密码）。

---

## 常见问题（FAQ）

- **为什么源码只有约 4.3 MB，而 Windows 安装包约 150.7 MB？**  
  源码仅包含本项目代码、样式、安卓工程与 2 份离线边界 `.bin` 数据；安装包完整内置了 Electron/Chromium/Node.js 运行时（~302 MB）、ONNX Runtime + DirectML 推理引擎（~179 MB）、FFmpeg 静态可执行文件（~79 MB）、sharp 原生库及应用资源（合计原始约 572 MB，NSIS/7z 压缩后约 151 MB）。
- **覆盖安装新版本会丢失已导入的模型文件吗？**  
  不会。安装器升级/重装与绿色版打包脚本都会自动无损保留 `resources\models\`，仅在软件内手工重新导入时才覆盖旧模型。
- **移入回收站会删除磁盘原文件吗？**  
  不会。只有主动执行「清空回收站」或「彻底删除」并完成二次确认后，才会删除本地原始文件。

---

## 开源协议与重要声明

- **许可证**：本项目本体源代码遵循 **[`GNU General Public License v3.0 or later (GPL-3.0-or-later)`](./LICENSE)**（因内置打包 `ffmpeg-static` / FFmpeg，且要求修改或衍生代码同样保持 GPL-3.0 开源）。
- **AI 模型非商用声明（重要）**：人脸识别模型包中的 **InsightFace `antelopev2` 预训练权重上游标明仅限个人学习与非商业学术研究使用（Non-Commercial Research Only）**，严禁用于任何商业产品、付费服务或营利性分发；源码 GPL-3.0 许可不改变第三方预训练模型的原始授权约束。
- **相关文档**：
  - [`LICENSE`](./LICENSE) — GPL-3.0 开源协议全文
  - [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) — 第三方开源软件、地图 API 与 AI 模型授权说明
  - [`DISCLAIMER_AND_PRIVACY.md`](./DISCLAIMER_AND_PRIVACY.md) — 免责与隐私声明（含第三方地图 API 与公网风险提示）
  - [`CHANGELOG.md`](./CHANGELOG.md) — 版本更新日志
  - [`CONTRIBUTING.md`](./CONTRIBUTING.md) — 贡献指南与提交前隐私自检清单
  - [`SECURITY.md`](./SECURITY.md) — 安全策略与漏洞私密反馈渠道
