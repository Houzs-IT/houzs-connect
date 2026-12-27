# Houzs Connect — 工作规则（每个 Claude session 都会加载）

项目说明见 `README.md`，架构见 `docs/ARCHITECTURE.md`。

## UI 控件规则（参考 Instagram @ux.amish，已按本项目调整）

用户说"加 dropdown"时，先判断该用哪种控件，并用一句话说明原因。先用系统里已有的
组件，没有才新建；新建的做成共用组件，不要每页各写一个。

选值：
- 2–4 个固定选项 → Segmented control，全部显示（还没有共用组件，第一次用到时建在
  `src/components`）
- 5 个以上，或会持续增加（联系人、模板、标签）→ 可打字搜索的下拉：
  `src/components/SearchableSelect.tsx`
- 可选多个 → Multi-select，已选项显示为 chips
- 可自由输入、只需要建议 → Autocomplete

执行操作：
- 行或单据操作 → ⋯ Menu（`src/components/RowMenu.tsx`），Delete 放最后并用红色
- 右键 → Context menu，只当辅助，不能是唯一入口
- 搜索全部功能 → Command palette（Ctrl+K / ⌘K），只在用户要求时才扩展，不能取代
  看得见的按钮；已有 `src/components/shell/CommandPalette.tsx`，目前只搜对话和联系人

必做：处理 loading、无结果、加载失败；支持键盘；手机上容易点选。
