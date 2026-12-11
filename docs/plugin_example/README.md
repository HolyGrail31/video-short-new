# 插件范例（不在正式菜单里）

`hello_cube/` = docs/PLUGIN_CONTRACT.md §7 的完整可编译范例。试用：

```bat
copy docs\plugin_example\hello_cube\meta.json  studio\src\v2\plugins\hello_cube\
copy docs\plugin_example\hello_cube\index.tsx  studio\src\v2\plugins\hello_cube\
copy docs\plugin_example\hello_cube\hello_cube.py pipeline\v2_plugins\
node tools/sync_plugins.mjs
node tools/check_plugins.mjs
```

试完删掉这 3 个文件再跑一次 `node tools/sync_plugins.mjs` 即可恢复。
