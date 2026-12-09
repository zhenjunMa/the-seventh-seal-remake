# The Seventh Seal Remake

《第七封印：魔神苏醒》的个人非官方浏览器重制，重现地图探索、剧情演出、即时战斗、队伍成长、装备合成和存读档。主线已接通至结局，支线和游戏系统已接入，仍待按正常成长路线完整试玩。

## 版本对比

两列均为浏览器重制版的实机截图，分别关闭和开启「高清素材」。点击图片可查看大图。

| 场景与说明 | 原版素材 | 高清素材 |
| --- | --- | --- |
| **白木森林 · 战斗**<br>英格妮迎战雪泥怪与森林狩猎者，可对照角色轮廓、战斗背景和界面。 | [![白木森林战斗：原版素材](remake/docs/screenshots/battle-original.webp)](remake/docs/screenshots/battle-original.webp) | [![白木森林战斗：高清素材](remake/docs/screenshots/battle-hd.webp)](remake/docs/screenshots/battle-hd.webp) |
| **火之谷 · 对话**<br>英格妮在火之谷入口与爱西琳交谈，可对照立绘和对白文字。 | [![火之谷对话：原版素材](remake/docs/screenshots/fire-valley-original.webp)](remake/docs/screenshots/fire-valley-original.webp) | [![火之谷对话：高清素材](remake/docs/screenshots/fire-valley-hd.webp)](remake/docs/screenshots/fire-valley-hd.webp) |
| **炎城三 · 焰坛连回道**<br>可对照石板路、砖墙和街道上的人物。 | [![炎城三街景：原版素材](remake/docs/screenshots/ember-city-original.webp)](remake/docs/screenshots/ember-city-original.webp) | [![炎城三街景：高清素材](remake/docs/screenshots/ember-city-hd.webp)](remake/docs/screenshots/ember-city-hd.webp) |

## 快速开始

需要 Python 3.12+、Node.js、FFmpeg（含 FFprobe）和《第七封印》的简体中文版安装包。请在仓库根目录执行命令。首次运行前，创建虚拟环境并安装依赖。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r remake/runtime/requirements.txt
```

Windows 下用 `python -m venv .venv` 创建虚拟环境，并将 `.venv/bin/python` 换成 `.\.venv\Scripts\python.exe`。

### 1. 导出素材

安装或解包 `第七封印简体中文版.exe`，把 `--original-dir` 指向包含 `GAME.exe` 和 `SYSTEM` 的游戏目录。默认素材校验以这份简体版安装包为基准。用于核对同名安装包的 SHA-256 为 `1433d83aa37a0c3f5cf543e510681291e43a517c3a80bf47e9535f008d502675`。

命令从安装目录读取运行数据、图片和音视频。重新导出时，脚本会复用通过校验的已有产物。

```sh
.venv/bin/python -B remake/runtime/tools/build_runtime.py --original-dir "/path/to/game"
```

只想校验安装目录和查看导出计划时，加 `--dry-run`。这条命令不会写入文件。

```sh
.venv/bin/python -B remake/runtime/tools/build_runtime.py --original-dir "/path/to/game" --dry-run
```

缺少音频时游戏会静默处理，缺少影片时会跳过播放并继续。载入背景按传入的原版目录导出，至少要有一张能解码且含可见内容的图片，进度条和边框仍需齐全。这些允许的缺失无需额外参数。

如果换了原版版本，脚本可能提示多出文件或同名文件的内容与基准不同。确认安装来源后，可以加 `--ignore-fingerprint` 重试。脚本仍会校验必需文件、读取的游戏数据和导出产物。

### 2. 启动游戏

```sh
.venv/bin/python -B remake/runtime/serve.py
```

在浏览器打开 [本地游戏](http://127.0.0.1:8767/)。结束后按 `Ctrl+C` 停止服务。

| 参数 | 作用 |
| --- | --- |
| `--port <端口>` | 修改服务端口，默认 `8767`。 |

#### macOS 本机试玩包

在 Apple Silicon Mac 上，先导出运行素材并按下一节安装静态和动画高清素材，再用装有 Pillow 的独立 Python 3.12 环境（例如由 `uv` 管理的 Python）运行。打包时用 Node.js 读取战斗素材分类。

```sh
.venv/bin/python -B remake/runtime/tools/package_release.py
```

产物为 `dist/mac/第七封印.app`，可以从 Finder 双击启动，或复制到其他目录后启动。试玩包包含原版和高清素材，在主菜单「说明 → 游戏设置」切换画质。游戏中返回标题切换时，设置会在下次启动生效。

第一次构建会下载并校验 Electron，并将高清素材编码为 WebP。普通贴图使用 q90，字库、遮罩和索引图保持无损，阴影、自发光层和战斗施放特效沿用原版素材。后续构建复用转换缓存。试玩包采用本机临时签名，图标取自项目根目录的 `第七封印简体中文版.exe`，也可以用 `--installer` 指定同版安装程序的路径。`F11` 或 `Control+Command+F` 切换全屏。

试玩包使用本地端口 `48767`，存档位于 `~/Library/Application Support/SeventhSeal/saves`。关闭正在运行的试玩包后，可以用独立的应用数据目录同时隔离设置和存档：

```sh
open -n "dist/mac/第七封印.app" --args --user-data-dir="$(mktemp -d /tmp/seventh-seal.XXXXXX)"
```

### 3. 生成高清素材（可选）

用装有 Real-ESRGAN 的 Python 环境运行。第一条生成界面和静态场景，第二条生成动画图集。

```sh
python -B remake/runtime/tools/export_hd_menu.py --weights "/path/to/RealESRGAN_x4plus_anime_6B.pth"
python -B remake/runtime/tools/export_hd_animations.py --weights "/path/to/RealESRGAN_x4plus_anime_6B.pth"
```

| 参数 | 适用脚本 | 作用 |
| --- | --- | --- |
| `--weights <文件>` | 两个脚本 | 指定本地 Real-ESRGAN 模型权重。 |
| `--repack-maps` | `export_hd_menu.py` | 将已安装的高清大地图切成纹理页，无需模型。保留已有的整图 PNG。 |
| `--include-fx-layers` | `export_hd_animations.py` | 额外导出招式/道具施放特效、阴影层和自发光层；默认跳过这些层（沿用原版帧），仅导出角色/Boss 本体、地图物件、场景与状态特效。 |
| `--repack-effects` | `export_hd_animations.py` | 按原版特效资源重排已安装的高清特效图集，直接复用现有高清像素。 |
| `--plan` | 两个脚本 | 只检查导出范围和数量。 |

游戏内的动态文字共用普通 1× 和高清 2× 两张 Noto Serif CJK SC 位图图集。素材导出和打包会校验字形覆盖及图集指纹。修改了游戏文案而需要补字时，可用仓库锁定版本的 `NotoSerifCJKsc-Regular.otf` 重新生成两张图集。

```sh
python -B remake/runtime/tools/export_game_font.py --font "/path/to/NotoSerifCJKsc-Regular.otf"
```

素材默认输出到 `remake/runtime/web/assets/hd/`，已有且通过校验的素材会复用。「高清素材」默认关闭，生成后在游戏画面下方开启并刷新页面。缺少高清版的素材会用原版显示。

## 操作与存档

方向键或 `WASD` 移动，`Shift` 切换跑走，`Tab` 切换队员，`Esc` 打开菜单或返回，空格交互或确认，`F4` 快速保存，`F5` 快速读取。

按一下 `Ctrl` 开启 2×，再按一下恢复 1×。探索、人物及场景动画、剧情演出、字幕、对白、战斗、进战转场和战斗音效都会随倍率切换。字幕和对白会自动翻页、继续，遇到选项时等玩家选择并确认。

战斗中高亮普通技巧时，INFO 显示名称和原版技能说明。轮盘和技能列表中的编成技巧都会按编成顺序显示 `编成名=技能一 + 技能二`，轮盘还会显示技巧消耗。

演出或对白确定下一场剧情战后，优先预载战场、角色入场素材和战斗界面，再分批准备敌方招式。追击沙帝斯和连续剧情战使用同一流程，预载页保留到战后。随机遇敌按当前遇敌池预载，回地图时保留预算内已用过的招式页和纹理，切换遇敌池、离开遇敌区或读档时释放。敌人到行动时仍按战况选招，缺页沿用战斗内加载。

面对附近人物按空格，或用鼠标点击人物，可以发起交谈。贴近且附近只有一名可交谈人物时，玩家也可直接按空格。已显示的交谈提示在距离和角度边缘留有少量余量。角色会在需要时走到交谈距离，再按双方在画面上的角色锚点转向最接近的八方向。

靠近普通出口时会预载目标地图的布局和落点首屏素材，包括背景、物件、人物和阴影。踩到出口后，首屏就绪即可切换，屏外素材继续加载。上一张地图的素材在探索中保留 15 秒，方便立即折返。确认大地图目的地、读档或开始新游戏时会显示原版插画和进度条，场景就绪后立即收起。

地图环境音会随角色与原版声源的距离和方位调整，并受音效音量控制。素材构建会记录安装目录中缺少的原声文件。

`remake/saves/` 中的 `SaveGame0.Dat` 至 `SaveGame19.Dat` 为普通档，`Game.SAV` 为快速档。

武器锻造按角色当前装备的武器判断进度。列表隐藏该角色已达到的阶段，缺少材料时仍可查看配方。锻造成功后列表立即刷新。

## 游戏事件索引

### 主线事件索引

按剧情顺序核对阶段进度，试玩时可留普通存档回测。

| 阶段 | 主区域 | 关键事件／阶段结束标志 |
| --- | --- | --- |
| 01 | 序章／火之谷 | 序章结束，在火之谷开始操作英格妮。 |
| 02 | 火之谷 | 到王厅邀请凯同行，回住处领取装备，离谷前往大地图。 |
| 03 | 白木森林／炎城 | 初次探索白木森林、抵达炎城，接受锻材店寻回血花镧的委托。 |
| 04 | 里白木森林／炎城 | 找回血花镧并交还，取得火之键，继续调查遗失的臂环。 |
| 05 | 里白木森林／幻影之森 | 解决封路怪物，取得日之石版、月之石版，进入幻影之森取回火之霞光手环。 |
| 06 | 炎城／火之谷 | 交还手环后返谷，调查怪物来袭，朱特加入队伍。 |
| 07 | 炎城／封印之森 | 拜访塔巴斯，依线索寻找三件法雷斯法器。 |
| 08 | 炎城工会／封印之森 | 合成法雷斯剑，返回结界装置完成封印战斗，再访塔巴斯。 |
| 09 | 炎城／飘城 | 委托侦探调查封印之谜，转入佛兰珂视角，在法王城与图书馆查找线索。 |
| 10 | 图书馆／研究所梦境／火之谷 | 阅读古书进入研究所梦境，从封印处返回图书馆；回房休息，剧情转回火之谷。 |
| 11 | 火之谷祭坛 | 得知火水晶被夺、凯先行追赶，英格妮与朱特出发追踪。 |
| 12 | 白木森林／翠碧湖 | 穿过森林，完成融湖与凯会合的剧情，经湖中洞窟返回炎城。 |
| 13 | 炎城／炎空塔 | 追击中的同行、分头两条路线在空塔衔接，娃蒂加入，搭空浮舟前往飘城。 |
| 14 | 飘城／空浮舟 | 与佛兰珂同行，休整后再次登舟；赛拉飞尔加入，进入妖精森林。 |
| 15 | 妖精森林／森林封印处 | 启动六处机关，解除迷雾与藤蔓封印，打开神殿通路。 |
| 16 | 神殿 | 通过五段阶梯战斗与广场战斗，经历魔王复活，退出神殿追往劲风岛。 |
| 17 | 力城／飘城／东大陆海岸 | 经力城空塔返回飘城，从大广场离城到海岸，搭船抵达劲风岛。 |
| 18 | 劲风岛／圣山 | 经过风妖精之村登上圣山，完成贝鲁吉斯战斗与圣山巨变剧情，返回海岸。 |
| 19 | 东大陆海岸／飘城／炎城／火之谷 | 与水智者交谈、取得水之键，经飘城和炎城返谷，与凯会合。 |
| 20 | 火之谷祭坛／结局 | 前往祭坛，完成剧情战斗、终章演出与结局，返回标题画面。 |

### 支线事件索引

| 主区域 | 支线事件 |
| --- | --- |
| 火之谷 | 烈南寻找阿宝的委托（地心）；学习爱西琳援攻（火之谷入口）；学习烈南援攻（烈南住处）；取回朱特修好的装备（火战士住处） |
| 炎城 | 热匠工坊街捉迷藏；拉姆的锻材委托；早期失窃案与侦探委托；蒂娜寻找洛克（后续：力城、妖精森林）；工会入会与晋级委托（铂丝乌金、紫龙晶、爱尔希家、下水道失窃案）；秘密赌场的乐透、转轮与字谜；道具店古代石像 |
| 飘城 | 工会后续晋级（苔藓水晶、茶晶水晶）；宿屋魔法石阵谜题；蜂鸟尾羽换矿；小涵的音乐盒；民家古代石像；寻找布里奇（后续：妖精森林）；封印石版线索、罗菲的古文委托与流风竖琴交换；终章前邀请佛兰珂再次同行（海岸线索→法王城） |
| 力城 | 工会狼人调查（后续：妖精森林）；席多夫妻与恍神解药；锻造师的霞光纠纷；空塔前广场古代石像 |
| 妖精森林 | 森林古代石像 |
| 翠碧湖／地下研究所 | 工会最终委托与地下研究所探索；地下第25层、封印之间的古代石像 |
| 神殿 | 神殿前广场古代石像 |
| 封印遗迹 | 六元素石版收集与合成；绝灭之地、迷恋之渊、回旋之风、炼狱之路、沉寂之梦、审判之光六类试炼；封印圣殿的隐藏挑战 |

同周目测试支线时，炎城早期先核对蒂娜、侦探和运河居民的线索，避免错过下水道调查窗口；六类试炼完成后再合成六元素石版。

## 开发入口

正式游戏在 `remake/runtime/`，由 Python 提供本地服务和存档接口，浏览器以 Phaser 3.90.0 渲染 640×480 的游戏画面。

- `web/app.js` 装配游戏，`web/controllers/` 管流程，`web/core/` 管规则与状态，`web/phaser/` 和各视图负责显示。剧情统一由 StoryFlow 执行，事件和奖励通过事务提交。
- `web/content/` 存放任务与事件，`web/data/runtime_content.json` 登记地图、角色与演出。调整 `web/data/config/` 中的 `parameters` 后刷新页面即可生效。
- `tools/` 存放导出和检查工具。开发约定见 [remake/AGENTS.md](remake/AGENTS.md)。

导出完成后，运行 `.venv/bin/python -B remake/prototype/serve.py` 可打开 [原型预览](http://127.0.0.1:8765/)。

<details>
<summary>自定义高清素材包格式</summary>

高清包位于 `remake/runtime/web/assets/hd/`，其中的图片沿用原素材相对路径。以一张 2 倍立绘为例，将 `496×616` PNG 放在 `dialogue_ui/faces_026.png`，并在高清包根目录写入 `manifest.json`。清单的宽高是原图尺寸，`scale` 支持 2、3 或 4。

```json
{
  "version": 1,
  "images": {
    "/assets/dialogue_ui/faces_026.png": { "width": 248, "height": 308, "scale": 2 }
  }
}
```

界面字体随游戏资源提供。画质开关同时选择位图字库的普通或高清图集。

</details>

## 版权说明

本项目新增且有权授权的代码、工具和文档采用 [MIT License](LICENSE)。

原版《第七封印：魔神苏醒》的程序、素材、剧情及相关商标归各自权利人所有，不在上述授权范围内。对比截图用于展示重制效果。仓库不分发原版程序或可供游戏加载的提取素材包。

Phaser 采用 [MIT 许可证](remake/runtime/web/vendor/phaser/LICENSE.md)。游戏的位图字库源自 Noto Serif CJK SC，采用 [SIL Open Font License 1.1](remake/runtime/builtin/fonts/LICENSE.txt)。
