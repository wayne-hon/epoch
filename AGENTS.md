# 仓库知识维护

- 修改行为、数据口径、接口或运行方式前，先读 [知识库](docs/README.md)。用 `node scripts/check-docs.mjs --impact <仓库相对路径>` 定位相关主题，完成后不带路径再查一次。
- 同一改动中同步更新受影响的权威主题与验证方法。若只是内部实现变化，不写任务总结、不刷新日期、不复制 API 表。新增主题先确认现有页面无法承载，页首登记可点击的实现或测试依据。
- 运行 `node scripts/check-docs.mjs --sync` 更新目录，再运行 `node scripts/check-docs.mjs`。自动目录不手改；未映射文件表示可能缺少主题关联，不表示必须新建页面。
