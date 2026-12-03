# 图片管理器 (Photo Manager)

Electron 桌面应用（原生 JS，无前端框架），用于浏览大量照片、打标签、写笔记、在高德地图上查看拍摄位置。
**所有照片信息都以 Markdown 保存在本地，不修改原始照片。**

## 功能
- 列表视图：左侧文件名列表（← 上一级、筛选、计数）、中间大图（Ctrl+←/→ 切换）、右侧「图片信息」（标签、笔记、地点、拍摄时间、相机）。
- 地图视图：高德栅格底图（Leaflet，无需 Key）+ markercluster 聚合；点击聚合圈/标记弹出缩略图网格（分页，24 张/页），点击缩略图选中该照片。
- 标签：点击药丸标签切换；输入新标签后「+ 添加」。笔记：输入后自动保存。
- 筛选：按标签、有笔记、有位置。
- 导出笔记：把当前目录所有有标签/笔记的照片合并导出为一个 .md。
- 删除照片：确认后移入回收站（`shell.trashItem`），绝不永久删除；对应 .md 同时移入回收站。
- 记住上次打开的目录；扫描结果缓存（按路径+修改时间+大小），缩略图懒加载并缓存。
- GPS 按 WGS84 读取，显示在高德地图时转换为 GCJ-02；.md 里保存的是原始 WGS84 坐标。

## 数据格式
每张照片对应一个 md，位于**照片所在目录**下的 `.图片笔记/` 文件夹：`<照片目录>/.图片笔记/<原文件名>.md`

```markdown
---
file: "IMG_20260501_102030.jpg"
taken: "2026-05-01 10:20:30"
latitude: 39.896886      # WGS84
longitude: 116.41435
address: "北京市东城区…"    # 可选，可手工填写
camera: "Xiaomi 14 Ultra"
tags: ["旅行","北京"]
---

这里是笔记正文（Markdown）。
```
没有标签和笔记的照片不会生成 md。拷贝/备份照片目录时带上 `.图片笔记` 即可保留全部信息；用 Obsidian 等也可直接打开。

## 开发
```bash
npm install
npm start          # 运行
npm test           # 先 python3 test/make-images.py /tmp/pm-test/photos 生成带 GPS 的测试图
```

## 打包
Windows 安装包里的可执行文件是 ASCII 名 `PhotoManager.exe`（避免 NSIS 在中文进程名上误报「无法关闭」），桌面/开始菜单快捷方式和窗口标题仍是「图片管理器」。

### Windows x64 (NSIS 安装包)
在 Windows 上：
```powershell
npm install
npm run dist:win     # 输出 release\图片管理器-Setup-1.0.1-x64.exe
```
（也可在 Linux/macOS 上交叉构建，需要网络下载 Electron 与 NSIS。）

### macOS Apple 芯片 (arm64 dmg) —— 已配置，尚未构建
在 Apple 芯片 Mac 上：
```bash
npm install
npm run dist:mac     # 输出 release/图片管理器-1.0.1-arm64.dmg
```
代码全部跨平台（路径处理、回收站、图标均走 Electron API），无需改动。未签名的 dmg 首次打开需「右键 → 打开」；若要公证，需在 `build.mac` 加入 Apple 开发者证书配置。

## 限制
- HEIC/HEIF：可读取 EXIF（时间、GPS），但 Chromium 无法显示图像，大图/缩略图会为空；JPEG/PNG/WebP/GIF/BMP 正常。
- 不支持视频；MVIMG（动态照片）按 JPEG 读取其 EXIF。
- 地图底图使用高德公开栅格瓦片（无 Key），需联网；仅限个人使用。
- 反向地理编码（坐标→地址）未内置，`address` 可手工填写。
