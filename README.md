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

> 本页已完整收录《相册 v1.0.0 图文软件使用手册》全部内容（**所有截图均基于 AI 合成示例图制作，不含任何个人隐私信息**）。安装包、绿色版、Android 安装包及可选 AI 模型包请前往 [GitHub Releases v1.0.0](https://github.com/linyingfeng/photos-app/releases/tag/v1.0.0) 下载，对应 SHA-256 校验值直接列于 Release 说明表格中。

---

## 目录
1. [核心功能全景](#1-核心功能全景)
2. [下载、快速安装与模型包导入](#2-下载快速安装与模型包导入)
3. [图库视图与外观主题](#3-图库视图与外观主题)
4. [回忆（那年今日）与批量多选](#4-回忆那年今日与批量多选)
5. [右键快捷菜单](#5-右键快捷菜单)
6. [大图灯箱 · 人脸框悬停与 EXIF](#6-大图灯箱--人脸框悬停与-exif)
7. [文件夹、虚拟相册与统一「新增」选择器](#7-文件夹虚拟相册与统一新增选择器)
8. [AI 人物相册与智能分类](#8-ai-人物相册与智能分类)
9. [地点足迹与 AI 自然语言搜索](#9-地点足迹与-ai-自然语言搜索)
10. [系统设置、托盘快捷开关与 YAML 持久化](#10-系统设置托盘快捷开关与-yaml-持久化)
11. [网页模式与纵深安全防护](#11-网页模式与纵深安全防护)
12. [手机网页端专属适配](#12-手机网页端专属适配)
13. [Android 64 位客户端与实时转码](#13-android-64-位客户端与实时转码)
14. [从源码编译 & 常见问题（FAQ）](#14-从源码编译--常见问题faq)
15. [开源协议、AI 模型合规与隐私声明](#15-开源协议ai-模型合规与隐私声明)
16. [引用的开源软件与模型](#16-引用的开源软件与模型)

---

## 1. 核心功能全景

| 形态 | 核心亮点 |
| --- | --- |
| **桌面客户端（Windows x64）** | 提供安装版与绿色解压版，支持自定义安装路径；**亮白 / OLED 纯黑 / 跟随系统**三套主题，**自由 / 紧凑 / 网格**三视图与排序独立记忆 |
| **本地离线 AI（按需分离导入）** | GPU DirectML（NVIDIA / AMD / Intel 独显与核显）加速：**人脸检测聚类与头像居中裁剪**、**186 类中文零样本场景识别**、**自然语言与语义混合搜索**；模型包与安装包彻底分离 |
| **双栈安全网页端（HTTP/HTTPS）** | 默认关闭，支持 IPv4 / IPv6 双栈访问；**Argon2id 强密码 + 离线 TOTP 二次验证 + IP/域名白名单 + 公网开关**；移动端专属手势与视频降分辨率实时转码 |
| **Android 64 位原生客户端** | `arm64-v8a`（API 26–35），Material Design 3；**仅支持 HTTPS** 并校验证书 SHA-256 指纹、多账号切换、正式 RSA-4096 签名支持后续覆盖升级 |

- **零遥测 · 零云端上传**：照片、视频、索引、人脸特征与场景向量 100% 存储于本机。
- **百万级索引实测**：超过 25,000 项自动切换流式 NDJSON 存储 + Int8 量化向量与 Top-K 最小堆检索，核显 PC 亦流畅可用。
- **原文件只读保护**：收藏、相册、标签、人物、场景与回收站均为软件映射；仅在主动执行「清空回收站」或「彻底删除」并二次确认后才会删除磁盘原文件。

---

## 2. 下载、快速安装与模型包导入

请前往 [Releases v1.0.0](https://github.com/linyingfeng/photos-app/releases/tag/v1.0.0) 下载对应文件（每个文件的 SHA-256 校验值直接列于 Release 说明页表格中）：

| 文件 | 体积（约） | 说明 |
| --- | ---: | --- |
| `photos-app-1.0.0-win-x64-setup.exe` | 150.7 MB | Windows 10/11 64 位安装版（不含 AI 模型，升级自动保留） |
| `photos-app-1.0.0-win-x64-portable.zip` | 212.2 MB | Windows 10/11 64 位绿色解压版（不含 AI 模型） |
| `photos-app-1.0.0-android-arm64.apk` | 5.7 MB | Android 8.0+ 64 位正式签名安装包（`arm64-v8a`） |
| `photos-app-models-face-1.0.0.zip` | 266.0 MB | 可选：人脸识别模型包（⚠️ 仅限个人学习/非商业学术研究） |
| `photos-app-models-scene-1.0.0.zip` | 1002.2 MB | 可选：场景识别模型包（Chinese-CLIP ViT-H/14） |

### 环境要求

- **桌面端运行**：Windows 10 / 11（64 位 x64）；内存建议 8 GB 以上（16 GB 更佳；百万级索引建议 16 GB+ 与 SSD）；显卡可选支持 DirectML 的 NVIDIA / AMD / Intel 独立显卡或核显。
- **安卓端运行**：Android 8.0 及以上（API 26–35），64 位架构（`arm64-v8a`）；需连接到已开启「网页模式」的电脑端 HTTPS 服务（默认端口 `27183`）。
- **源码开发与编译**：Windows 端 Node.js 20+（推荐 22/24 LTS）、npm、Python 3（可选）；安卓端 JDK 17、Android SDK 35（Build-Tools 35.0.0）、Gradle 8.10.2。

### 快速上手四步
1. **安装桌面客户端**：双击运行 `photos-app-1.0.0-win-x64-setup.exe`（支持自定义安装路径；升级或覆盖重装同一版本时，安装器会自动强关托盘后台进程并无损保留 `<安装目录>\resources\models\` 中已导入的 AI 模型文件）。如使用绿色版，解压 `photos-app-1.0.0-win-x64-portable.zip` 到任意可写目录，进入 `photos-app-1.0.0-win-x64` 目录双击 `相册.exe` 即可运行（模型文件存放在绿色版目录下的 `resources\models\`）。
2. **添加本地媒体库**：打开软件 → 点击左下角「`+ 添加文件夹`」导入照片/视频目录，自动扫描生成缩略图与索引（绝不移动或修改原文件）。
3. **导入 AI 模型包（可选，仅电脑端 / PC 网页端支持）**：进入「`设置 -> AI 智能识别`」，分别导入 `photos-app-models-face-1.0.0.zip`（约 266 MB）与 `photos-app-models-scene-1.0.0.zip`（约 1002 MB），导入完成后原压缩包可删除。未导入模型时仍可完整使用图库、回忆、文件夹、相册、地点、标签、视频与收藏等功能。
4. **安装安卓端（可选）**：将 `photos-app-1.0.0-android-arm64.apk` 传至手机安装，填入电脑端域名或 IP 与 HTTPS 端口（默认 `27183`）即可连接。本版已采用正式 **RSA-4096 PKCS12** 密钥签名，后续同源正式版可直接覆盖升级。

**校验下载文件完整性（PowerShell）：**
```powershell
Get-FileHash <下载的文件名> -Algorithm SHA256
```
将输出结果与 [Release v1.0.0](https://github.com/linyingfeng/photos-app/releases/tag/v1.0.0) 页面表格中的 `SHA-256` 核对一致即可。

---

## 3. 图库视图与外观主题

支持 **亮白模式 / 纯黑 OLED 黑暗模式 / 跟随 Windows 系统** 三套外观，以及 **自由 / 紧凑 / 网格** 三视图切换。

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/gallery-light.jpg" alt="亮白模式 · 自由视图" /><p align="center"><sub>亮白模式 · 自由视图</sub></p></td>
    <td width="50%"><img src="docs/screenshots/gallery-oled.jpg" alt="暗黑模式 · 纯黑 OLED" /><p align="center"><sub>暗黑模式 · 纯黑 OLED</sub></p></td>
  </tr>
</table>

- 每个页面独立记忆排序方式与视图大小。
- 左下角实时显示主文件夹所在磁盘的占用率与剩余空间。
- 右上角「`上传`」支持下拉选择**上传文件**或**上传文件夹**至设定的上传文件夹。

---

## 4. 回忆（那年今日）与批量多选

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/memories.jpg" alt="回忆 那年今日" /><p align="center"><sub>回忆（那年今日）· 幻灯片自动播放</sub></p></td>
    <td width="50%"><img src="docs/screenshots/select-collapsed.jpg" alt="网格视图与批量多选" /><p align="center"><sub>网格视图 · 侧栏收起与顶部多选栏</sub></p></td>
  </tr>
</table>

- **回忆**按「今天 N 号回溯至上月 N+1 号」智能筛选历年同期照片/视频（自动处理闰年与跨月），播放时长跟随设置中的幻灯片间隔。
- 点击左侧「**收起**」仅保留图标并记住状态；切换页面自动退出选择态，避免误操作。
- 批量多选支持：**全选 / 设为封面 / 收藏 / 添加到相册 / 添加到人物 / 标签 / 下载 / 删除**。

---

## 5. 右键快捷菜单

<p align="center">
  <img src="docs/screenshots/context-menu.jpg" alt="右键快捷菜单" width="82%" />
</p>

- **一键归类**：以封面网格弹窗直选相册、人物与标签。
- **原地详情**：不跳转页面，直接在当前页弹出 EXIF 与位置卡片。
- **调整时间与位置**：保留经纬度输入并附带可拖动选点地图（支持图层切换与清除二次确认）。
- **设置为封面**：文件夹（支持 1–4 张滚动拼图）、相册、城市、人物、标签均支持。

---

## 6. 大图灯箱 · 人脸框悬停与 EXIF

<p align="center">
  <img src="docs/screenshots/lightbox-face-exif.jpg" alt="大图灯箱 人脸框悬停与 EXIF" width="82%" />
</p>

- **人脸框悬停识别**：鼠标移至含人脸的照片区域时，自动显示白框与对应人物姓名。
- **全区域流畅手势**：点击或拖拽左/右 1/3 切换上一张/下一张（展开详情时自动左移不遮挡），滚轮缩放、双击放大/缩小、按住中部下滑平滑收起。
- **视频与动态照片**：Live 图自动播放；视频点击暂停、双击全屏、支持截帧设为视频封面与全局音量记忆；键盘 `← / →` 在图片模式下切张，在视频模式下快退 / 快进 5 秒。
- **右上角按钮顺序**（从右向左）：`更多`（再次点击收起）/ `详情` / `删除`。

---

## 7. 文件夹、虚拟相册与统一「新增」选择器

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/folders.jpg" alt="文件夹 1–4 图拼图封面" /><p align="center"><sub>文件夹 · 1–4 图拼图封面</sub></p></td>
    <td width="50%"><img src="docs/screenshots/albums.jpg" alt="我的相册 虚拟映射集合" /><p align="center"><sub>我的相册 · 虚拟映射集合</sub></p></td>
  </tr>
</table>

<p align="center">
  <img src="docs/screenshots/add-picker.jpg" alt="统一新增照片选择器" width="76%" />
</p>

- **文件夹**：仅展示包含照片/视频的目录，多层子目录自动并排排序，支持自选 1–4 张照片按顺序滚动设置拼图封面。
- **相册 / 收藏 / 标签**：仅记录映射关系，删除不会动磁盘原文件；从子项返回上一层级自动保持原滚动位置。
- **统一「新增」选择器**：相册、人物、智能分类、标签共用同一固定尺寸弹窗，支持「图库照片」时间轴滚轮加载与「按文件夹」仿 Windows 大缩略图逐级浏览子目录。

---

## 8. AI 人物相册与智能分类

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/people.jpg" alt="人物相册 居中裁剪肖像" /><p align="center"><sub>人物相册 · 人脸居中 4:3 肖像封面</sub></p></td>
    <td width="50%"><img src="docs/screenshots/smart-category.jpg" alt="智能分类 媒体类型与 AI 场景" /><p align="center"><sub>智能分类 · 媒体类型 + 186 类中文场景</sub></p></td>
  </tr>
</table>

- **人物相册**：自动居中裁剪人脸头像；支持右键重命名、隐藏、删除映射，以及多选**合并人物**、**隐藏人物**与**局部重新识别**。
- **智能分类**：自动识别**动态照片、40MP+ 高像素、全景、360°、截图、视频**等媒体类型，并基于 Chinese-CLIP ViT-H/14 提供 186 类中文零样本场景分类。
- PC 客户端、PC 网页端与手机网页端均支持单独**清除人脸数据**或**清除场景数据**（不影响原照片）。

---

## 9. 地点足迹与 AI 自然语言搜索

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/places-cities.jpg" alt="地点 城市/地图/足迹" /><p align="center"><sub>地点 · 城市 / 3D 地图 / 足迹</sub></p></td>
    <td width="50%"><img src="docs/screenshots/search-ai.jpg" alt="AI 自然语言与语义搜索" /><p align="center"><sub>AI 自然语言 + 语义混合搜索</sub></p></td>
  </tr>
</table>

- **离线城市判别**：内置高精度城市与国家边界数据（仅用于本地归类与足迹渲染）。
- **在线地图与足迹**：支持高德 / 腾讯 / 百度三源切换（需在设置中填入个人 Key/AK）；足迹支持点亮中国城市与世界国家，随缩放智能标注。
- **AI 智能搜索**：支持「年份 + 地点 + 人物 + 场景 + 描述」自然语言长句与关键词混合检索（如「海边 日落」「2022年黄昏在海边散步的人」「甘孜」「人物2」）。

---

## 10. 系统设置、托盘快捷开关与 YAML 持久化

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/settings-top.jpg" alt="设置 启动/网页模式/显示" /><p align="center"><sub>启动 / 网页模式 / 显示外观</sub></p></td>
    <td width="50%"><img src="docs/screenshots/settings-web.jpg" alt="设置 地图/AI模型/媒体库" /><p align="center"><sub>在线地图 / AI 模型导入 / 媒体库</sub></p></td>
  </tr>
</table>

- **托盘菜单快捷切换**：右键右下角托盘图标即可快速切换开机自启动、启动最小化、网页模式、外观主题、人脸识别与场景识别。
- **隐私友好细节**：地图 Key/AK 默认遮挡，点击按钮后才显示；人脸识别三个高级参数默认折叠于「高级设置」。
- **YAML 配置文件**：自动同步至 `%APPDATA%\photos-app\settings.yml`，手动修改后重启生效，界面修改即时生效并自动回写：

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

## 11. 网页模式与纵深安全防护

<p align="center">
  <img src="docs/screenshots/web-login.jpg" alt="网页模式安全登录" width="76%" />
</p>

- **HTTP + HTTPS 双栈**：默认 `27182` / `27183` 端口，完整支持 IPv4 与 IPv6。
- **Argon2id + 离线 TOTP 2FA**：强制强密码（≥8 位且包含大写字母/小写字母/数字/符号至少 3 类）；二次验证二维码仅首次或重置时显示。
- **白名单 + 公网开关**：默认关闭网页模式、默认仅允许内网白名单设备访问；公网访问需用户显式开启。
- **自动防火墙配置**：Windows 安装版单次中文确认后通过 `wscript.exe` 无黑框自动添加防火墙入站白名单。
- 网页端自动隐藏桌面管理项（如网页服务开关与模型导入），退出登录附带二次确认；默认 30 分钟无操作失效（可选「保持登录」）。

---

## 12. 手机网页端专属适配

<p align="center">
  <img src="docs/screenshots/mobile-showcase.jpg" alt="手机网页端 4 屏适配" width="96%" />
</p>

- **紧凑视图 + 双指捏合全局缩放**：捏合手势直接调节全局视图大小，下滑自动隐藏搜索框、上拉恢复。
- **边缘滑返 + MD3 过渡动画**：从屏幕左/右边缘向内滑动放开即可返回上一级。
- **独立「更多」页 + 底部导航栏拖拽排序**：支持自选 1–4 个常用页面并拖动排序；未导入人脸模型时自动隐藏「人物」选项。
- **视频降分辨率实时转码**：手机视频详情「更多 → 视频分辨率」支持 `原生 / 4K / 2K / 1080P / 720P / 480P / 360P` 后台转码流式播放，并由电脑后台记忆偏好，换机登录自动同步。

---

## 13. Android 64 位客户端与实时转码

| 特性 | 说明 |
| --- | --- |
| **仅支持 HTTPS 安全连接** | 支持域名 / IPv4 / IPv6 与自定义 HTTPS 端口（默认 `27183`）；遇到自签证书时弹出 SHA-256 指纹核对并绑定，防范局域网中间人攻击 |
| **失败回跳与多账号切换** | 连接失败或账号密码错误时自动回到配置页并给出明确提示；登录后在「更多」页支持一键切换多个账号 |
| **正式 Release 签名分发** | 采用 RSA-4096 PKCS12 正式密钥签名（私钥严格离线保管），后续同源正式版可直接覆盖升级无需卸载 |
| **纯净 64 位与 MD3 图标** | 仅 `arm64-v8a`（API 26–35），零 32 位 `.so` 库，完整适配 Android 13–15 单色主题图标 |

---

## 14. 从源码编译 & 常见问题（FAQ）

### Windows 桌面端（Node.js 20+）
```bash
npm install
npm start          # 开发模式启动
npm run dist       # 打包 Windows 安装版与绿色目录（自动保留便携模型）
npm run pack:models # 若 assets/models 已有模型，生成两个独立模型包 ZIP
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
输出路径：`android-app\app\build\outputs\apk\release\app-release.apk`。如需正式签名构建，通过环境变量 `PHOTOS_SIGNING_PROPS` 指向本地 `keystore.properties`（严禁上传 `.jks` 与密码）。

### 常见问题（FAQ）
- **Q1: 为什么源码包只有约 5 MB，而 Windows 安装包约 151 MB？**  
  源码仅包含本项目代码、样式、安卓工程、宣传图与 2 份离线边界 `.bin` 数据；安装包完整内置了 Electron/Chromium/Node.js 运行时（约 302 MB）、ONNX Runtime + DirectML 推理引擎（约 179 MB）、FFmpeg 静态可执行文件（约 79 MB）、sharp 原生库及应用资源（合计原始约 572 MB，NSIS/7z 压缩后约 151 MB）。
- **Q2: 为什么选择 `GPL-3.0-or-later` 开源协议？**  
  安装包内集成 `ffmpeg-static`（FFmpeg，`GPL-3.0-or-later`）。选用 GPL-3.0 既完全符合 FFmpeg 许可要求，也能保证任何修改或衍生版本同样保持开源。完整协议文本见 [`LICENSE`](./LICENSE)，第三方详情见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
- **Q3: 覆盖安装新版本或重新打包绿色版，会删掉已导入的模型吗？**  
  不会。升级/同版本重装及绿色版打包脚本均自动无损保留 `resources\models\`，仅在软件内手工重新导入时才覆盖旧模型。
- **Q4: 移入回收站会删除磁盘原文件吗？**  
  不会。只有主动执行「清空回收站」或「彻底删除」并完成二次确认后，才删除本地原始文件。
- **Q5: 下载文件后如何验证完整性？**  
  在 Windows PowerShell 中执行 `Get-FileHash <文件名> -Algorithm SHA256`，并与 [GitHub Release v1.0.0](https://github.com/linyingfeng/photos-app/releases/tag/v1.0.0) 页面表格中的 `SHA-256` 校验值核对一致即可。

---

## 15. 开源协议、AI 模型合规与隐私声明

- **开源协议**：本项目本体源代码遵循 **[`GNU General Public License v3.0 or later (GPL-3.0-or-later)`](./LICENSE)**（因内置打包 `ffmpeg-static` / FFmpeg，且要求任何修改或衍生版本同样以 GPL-3.0 开源）。
- **AI 模型非商用声明（重要）**：人脸识别模型包（`photos-app-models-face-1.0.0.zip`）中包含的 **InsightFace `antelopev2` 预训练权重（`SCRFD-10G` / `GLInt-R100` / `GenderAge`）**，其上游项目明确标明：**【仅限个人学习与非商业学术研究使用（Non-Commercial Research Only）】**。
  1. 严禁将受限预训练模型权重用于任何商业产品、付费服务或营利性分发；
  2. 公开托管或二次分发前，建议仅提供下载/转换指引或清晰标明非商用限制；
  3. 本项目的 `GPL-3.0` 许可协议不改变第三方预训练模型的原始授权约束；
  4. 完整第三方组件与模型许可清单见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
- **仓库治理与合规文档**：
  - [`LICENSE`](./LICENSE) — GNU GPL v3.0 开源协议全文
  - [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) — 第三方开源软件、地图 API 与 AI 模型授权说明
  - [`DISCLAIMER_AND_PRIVACY.md`](./DISCLAIMER_AND_PRIVACY.md) — 免责与隐私声明（含第三方地图 API 与公网风险提示）
  - [`CHANGELOG.md`](./CHANGELOG.md) — 版本更新日志
  - [`CONTRIBUTING.md`](./CONTRIBUTING.md) — 贡献指南与提交前隐私自检清单
  - [`SECURITY.md`](./SECURITY.md) — 安全策略与漏洞私密反馈渠道

---

## 16. 引用的开源软件与模型

感谢以下开源项目、依赖库与模型为本项目提供基础能力（完整条款与免责声明见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)）：

### Windows 桌面端与 Node.js 依赖

| 组件 | 版本 | 开源协议 | 用途说明 | 项目地址 |
| --- | --- | --- | --- | --- |
| Electron | 33.4.11 | MIT | 桌面应用外壳与渲染运行时 | https://github.com/electron/electron |
| Node.js / Chromium / V8 | 内置 | MIT / BSD | JS 运行时、网页引擎与多媒体基础 | https://nodejs.org/ |
| `onnxruntime-node` & DirectML | 1.19.2 | MIT | 本地 AI 推理（NVIDIA/AMD/Intel 加速） | https://github.com/microsoft/onnxruntime |
| `sharp` & libvips | 0.35.6 | Apache-2.0 / LGPL-2.1+ | 高速图片解码、缩略图与 HDR/ICC 处理 | https://sharp.pixelplumbing.com/ |
| `exifr` | 7.1.3 | MIT | EXIF / GPS / 拍摄参数解析 | https://mutiny.cz/exifr/ |
| **`ffmpeg-static` & FFmpeg** | 5.3.0 | **GPL-3.0-or-later / LGPL-2.1+** | 视频帧提取、HDR 转 SDR 缩略图与移动端实时转码 | https://ffmpeg.org/ |
| `electron-builder` | 24.13.3 | MIT | Windows 打包与 NSIS 安装包构建 | https://github.com/electron-userland/electron-builder |
| NSIS | 内置 | zlib / bzip2 / CPL | Windows 安装/卸载脚本引擎 | https://nsis.sourceforge.io/ |

### Android 64 位客户端依赖

| 组件 | 版本 / 范围 | 开源协议 | 项目地址 |
| --- | --- | --- | --- |
| AndroidX Core KTX / AppCompat / Activity KTX / WebKit | 1.x | Apache-2.0 | https://developer.android.com/jetpack/androidx |
| AndroidX Security Crypto (`EncryptedSharedPreferences`) | 1.1.0-alpha06 | Apache-2.0 | https://developer.android.com/reference/androidx/security/crypto/package-summary |
| Material Components for Android | 1.12.0 | Apache-2.0 | https://github.com/material-components/material-components-android |
| OkHttp | 4.12.0 | Apache-2.0 | https://square.github.io/okhttp/ |
| Kotlin & Kotlinx Coroutines | 1.9.x | Apache-2.0 | https://kotlinlang.org/ |
| Gradle Build Tool | 8.10.2 | Apache-2.0 | https://gradle.org/ |

### 本地 AI 开源模型（独立分离分发，不含于源码与安装包）

| 模型包 | 包含权重 | 来源项目 | 许可 / 使用限制 |
| --- | --- | --- | --- |
| `photos-app-models-face-1.0.0.zip` | SCRFD-10G (`det.onnx`)、GLInt-R100 (`rec.onnx`)、GenderAge (`genderage.onnx`) | [InsightFace `antelopev2`](https://github.com/deepinsight/insightface) | 代码 MIT；**预训练权重仅限非商业学术研究与个人学习使用** |
| `photos-app-models-scene-1.0.0.zip` | Chinese-CLIP ViT-H/14 (`img2vec.onnx`、`txt2vec.onnx`、`vocab.txt` 等) | [OFA-Sys / Chinese-CLIP](https://github.com/OFA-Sys/Chinese-CLIP) | Apache-2.0（以官方仓库声明为准） |
| `photos-app-models-scene-1.0.0.zip` | MobileNetV2 (`model_fp32.onnx` 等兜底分类权重) | ImageNet 预训练开源模型 | Apache-2.0（以官方仓库声明为准） |

### 密码学标准、离线地理数据与在线地图 API

- **密码学标准实现**：RFC 9106（Argon2id）、RFC 7693（BLAKE2b）、RFC 6238（TOTP），为本项目零依赖实现。
- **离线地理边界数据**：`lib/city-boundaries-hd.bin` 与 `lib/world-countries.bin`（仅用于本地离线城市归类与足迹轮廓展示，不具备法定测绘效力）。
- **在线地图服务（运行时由用户自备 Key / AK）**：[腾讯位置服务](https://lbs.qq.com/)、[高德开放平台](https://lbs.amap.com/)、[百度地图开放平台](https://lbsyun.baidu.com/)（本项目不内置、不代理任何地图密钥）。
