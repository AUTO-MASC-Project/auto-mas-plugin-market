# @auto-mas/auto-mas-plugin-market

从[官方插件目录](https://auto-masc-project.github.io/AUTO-MASC-Plugin-Center/index.json)浏览插件。管理员可以在托管 npm 环境中安装、更新和卸载插件。开发工作区继续在所属源码仓库中管理依赖。

## 安装前查看

安装或更新前，弹窗按所选版本显示它在 `package.json` 中声明的运行要求（Node.js、操作系统、处理器架构、必需和可选服务）与权限等级清单（`mas.levels`），并说明该版本是否经过插件目录审核。清单由作者声明，没有提供时如实说明。实际等级以安装后的「插件配置 → 插件详情」为准。

## 环境与依赖

在「插件市场 → 环境与依赖」预检 Runtime 升级、选择多个插件或指定软件包的目标版本。页面先读取本机已安装的版本，再检查远端更新。离线时仍可查看版本、设置锁定和恢复上一套环境。锁定的版本会保留。也可以将不再需要的插件标记为卸载，与其他变更一起预检。「预检全部推荐更新」按未锁定软件包的推荐版本生成新计划，标记卸载和指定了版本的软件包按标记处理。最新版仍与目标 Runtime 不兼容的插件会在预检里点名，标记卸载或指定兼容版本后重新预检。

Runtime 校验整套候选依赖，列出联动更新、移除项、警告与冲突。处理冲突后重新预检，确认清单并应用。预检本身不会替换运行中的程序。配置了桌面强化时，可从托盘发起只读预检。

更改插件市场配置中的软件包源可覆盖当前运行环境的源。使用自动设置时，市场优先读取运行环境保存的源，未设置时使用公共 npm 源。插件目录只用于发现插件。默认版本取自当前软件包源的 `latest` 标签，已弃用或预发布的版本不会自动选中。

恢复上一套运行环境会一并切换 Runtime 与插件，业务数据库和用户配置不会随版本回退。跨版本更新前请备份数据目录和外部数据库。

## 开发

在本仓运行 `corepack yarn install --immutable`、`corepack yarn typecheck` 和 `corepack yarn build`。将本仓作为 `market` 的官方开发工作区登记到 MASuzuran，即可在「插件配置 → 加载插件」中使用。前端资源变更后重新构建。

源码取自 [AUTO-MAS-Cordis-Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/2d809836c92ede7cdbcbc7b1f7b981dfab3bcc7b/plugins/market)，本仓独立维护。
