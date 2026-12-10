# @auto-mas/auto-mas-plugin-market

从[官方插件目录](https://auto-mas-project.github.io/AUTO-MAS-Corids-Plugin-Center/index.json)浏览插件，下载和安装时校验 npm 归档。打开「插件市场 → 依赖管理」查看已安装插件和可用的稳定版本，切换单个版本、更新所选插件或一键更新列表中全部可更新的插件。本地源码插件在所属仓库中更新。

Runtime 0.11.2 起，可卸载的插件会在保留配置和启停状态的情况下切换版本。需要使用全新后端进程的插件可以在包清单中声明 `"mas": { "restartRequired": true }`。界面会保留当前版本运行，提供「立即重启」和「稍后重启」。

在本仓运行 `corepack yarn install --immutable`、`corepack yarn typecheck` 和 `corepack yarn build`。将本仓作为 `market` 的官方开发工作区登记到 MASC，即可在「插件配置 → 加载插件」中使用。前端资源变更后重新构建。

源码取自 [AUTO-MAS-Cordis-Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/2d809836c92ede7cdbcbc7b1f7b981dfab3bcc7b/plugins/market)，本仓独立维护。
