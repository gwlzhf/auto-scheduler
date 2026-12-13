# Auto Scheduler MCP 1.4.0

从 1.2.0 升级：启动命令改为 `auto-scheduler`。可以保留原 Pi 注册名 `test_scheduler`，此时示例的 `auto_scheduler` 需替换为原注册名。

[GitHub Releases](https://github.com/gwlzhf/auto-scheduler/releases) 提供安装包及 SHA-256 校验文件。下载后用 `sha256sum -c auto-scheduler-1.4.0.tgz.sha256` 或 PowerShell `Get-FileHash .\auto-scheduler-1.4.0.tgz` 比对，再运行 `npm install -g ./auto-scheduler-1.4.0.tgz`。

## 推荐流程：AI + Pi codemode + scheduler

AI 把验收条件拆为独立需求 ID、提供审核过的 MCP 驱动与断言；用 `pi-example.txt` 的 codemode 循环跑 test_plan 或 test_campaign，复用宿主已连接的 C#、JS 或 CDP 工具，无需 HTTP 配置。AI 根据报告判断业务语义、补充漏测场景再跑。只在隔离环境做多轮回溯，reset 必须实际恢复并核实。下方 test_batch 是可选的独立执行方式。

### 历史快照和跨状态断言

例如，编辑后取消，验证正文、标题、修改标记。示例工具名是宿主白名单别名：

```json
{
  "capture":{"initialTitle":"ui.title"},
  "observe":[{"key":"ui","tool":"readNote","args":{}}],
  "requirements":[
    {"id":"edit","goal":"编辑正文","capture":{"oldBody":"ui.body"},
     "actions":[{"tool":"editBody","args":{}}],
     "check":{"path":"ui.dirty","op":"eq","expected":true}},
    {"id":"cancel","goal":"取消后恢复标题和正文","requires":["edit"],
     "actions":[{"tool":"cancelEdit","args":{},"after":"edit"}],
     "check":[{"path":"ui.title","op":"eq","snapshot":"initialTitle"},
              {"path":"ui.body","op":"eq","snapshot":"oldBody"},
              {"path":"ui.dirty","op":"eq","expected":false}]}
  ]
}
```

- 顶层 capture 在每轮首个完整观测后采集；需求 capture 在该需求每次派发动作前采集，重试观察不会覆盖。仅支持字符串、数值、布尔值，每处最多 32 项，名称全计划唯一。缺失、null 或对象阻止派发，返回 incomplete。每轮独立重建，不跨 reset。快照参与状态哈希，不在报告输出原值；record:true 仍会在进程内保留原始观测。
- check、when、always 的比较值恰选 expected、otherPath、snapshot 之一；尚未采集的引用不匹配。用 requires 保证顺序；always 从首次观测就生效，宜引用顶层快照。离线重放时从观察帧重新采集。
- test_report 和结束响应提供 summary（total/passed/failed/unverified）、matrix（每个需求的 status、派发次数 attempts、验证通过次数 verified、未尝试动作下标 untried）、gaps（未通过需求的 reason、等待依赖 waiting）。原因含 guard、after、no candidates、dependency、budget 和断言错误等。campaign 跨轮累计，曾通过后又失败以失败为准。单个需求的动作是备选项；每个必测场景请独立声明 ID。矩阵不推断未声明的业务规则，也不替代整体 status、分支剩余量或全局异常检查。

## 自主探索：C# / JS 共用 MCP tester

`test_batch({spec, timeoutMs:45000})` 在服务端连续调用 dotnet-host 的 HTTP MCP `tools/call → tester`，不直接执行代码，不需要 AI 逐步转发。支持同一计划混用 C#（ITestFixture）和 JS（Jint）。单批单路径，调用次数含观察；需要重置回溯时仍用 test_campaign。结束后 test_report({id}) 查看轨迹，test_close({id}) 释放。

给 auto-scheduler 设置环境变量 `TEST_SCHEDULER_MCP_CONFIG`，值为可信 JSON 文件绝对路径。端口改为本机 McpTestAgent 的 HTTP 端口。以下为协议示例，替换示例状态和断言为真实宿主的可用动作查询和执行代码：

```json
{
  "url":"http://localhost:12345/mcp",
  "tools":{
    "snapshot":{"phase":"observe","testType":"js","code":"ctx.assertTrue(true, 'state:' + JSON.stringify({ready:true, targets:['open']}));"},
    "interact":{"phase":"act","testType":"csharp","arg":"target","code":"public class Probe : ITestFixture { public System.Threading.Tasks.Task ExecuteAsync(ITestContext ctx) { var id = __ARG_JSON__; ctx.AssertTrue(id == \\"open\\", \\"allowed\\"); return System.Threading.Tasks.Task.CompletedTask; } }"}
  }
}
```

对应 spec：

```json
{
  "strategy":"mixed", "explore":true, "budget":51,
  "observe":[{"key":"ui","tool":"snapshot","args":{}}],
  "requirements":[{"id":"ui","goal":"探索可用动作",
    "actions":[{"tool":"interact","args":{},"repeatable":true,"discover":{"path":"ui.targets","arg":"target"}}],
    "check":{"path":"ui.ready","op":"eq","expected":true}}]
}
```

- 两种语言的观察脚本都用一条成功断言的名称传递 `state:` 加 JSON。C# 用 `ctx.AssertTrue(true, "state:" + json)`；JS 用上例。每次重新读取 targets，最多 128 个稳定 ID（字母数字、下划线、冒号、短横线，1–128 字符）。不自动遍历 WPF 控件，宿主应只返回可测试的动作，执行前重新检查权限和状态。discover 必须 repeatable，不与 choices/boundary 混用。支持 test_plan 和 test_campaign。
- 服务端别名绑定固定 phase、语言和代码，不接受计划下发代码。每个别名支持零个或一个标量参数；仅将 __ARG_JSON__ 放在普通表达式的完整字面量位置，不要放进字符串、注释或拼接执行代码。只在隔离夹具使用；超时中断 MCP 请求，不保证撤销宿主已执行的操作。已有 Pi MCP 连接可继续用 pi-example.txt 的循环，将 drivers 绑定到 tester；服务端独立批量模式需要 HTTP 端点。
- 默认检查 tester 编译错误、运行错误和断言失败，MCP 通信失败为 error。若需应用级异常检查，设 `diagnostics:"ui.errors"`，观察脚本每次额外提供 `errors:{consoleErrors:0,exceptions:0,unhandledRejections:0,httpErrors:0,crashes:0}`；非零失败，缺失或非法计数报错。不会自动订阅应用日志。
- strategy：coverage（默认，少访问优先）、random（候选均匀随机）、novelty（目标状态低频优先）、depth（偏向首次到达较深的目标，非严格 DFS）、mixed（按种子每步抽选，覆盖 40%，其余各 20%）。均遵守 guard、预算、重放和完成条件，不保证穷举。

## 维护与发布

推送 main 或提交 PR 时运行三平台测试。发布时同步更新 package.json、package-lock.json、index.js 中的版本，提交并推送 main，再执行 `git tag v1.4.0` 和 `git push origin v1.4.0`（替换为新版本号）。仅匹配版本的 v 标签且全部测试通过才创建 GitHub Release，不执行 npm publish。 如果标签事件未触发，请在 Actions → Test and release → Run workflow 选择对应的 v 标签（不是 main）手动执行。

## 1.2：回溯与离线分析

安装见下方，原有 test_plan/test_step/test_report/test_close/test_shrink 兼容。新增：

- test_campaign({spec, reset:{tool:"resetFixture",args:{}}, maxRounds:8, coverageKey:"chat_fixture"})：每轮从 reset 开始，宿主真实恢复初始状态才可提交 data:{reset:true}，否则立即停止。只允许隔离环境，所有动作必须 replaySafe:true。不要用真实发送/支付动作。通过 test_step 驱动，test_report.rounds 查看各轮动作和结果；详细 trace 与离线记录只保留当前轮。遇到失败停止，未探索完且轮次耗尽返回 incomplete。每轮独立 budget，最多 50 轮，待探索队列上限 2048。
- 回溯使用重置 + 前缀重放，逐步比较状态哈希并重验 guard；状态偏离时停止。statePaths 应覆盖决定后续分支的稳定业务字段，忽略时间、随机 ID。覆盖单位是状态、需求、动作和变体，不穷举等价路径。可选 coverageKey 需要服务环境变量 TEST_SCHEDULER_COVERAGE_DIR；按键和计划指纹在本地保存累计节点、尝试过的边及哈希盐。用专用私有目录，需求 ID 不放敏感数据。每轮结束写入，同键仅限单进程使用。再次运行优先未尝试边，不恢复中断会话。
- test_step_wait({id,token})：如果 next.waitMs 大于零，先调用它，再按返回 next 读取观测。单次最多等待 25 秒，仍有 waitMs 则继续等待。服务端异步计时，不消耗步骤，不触发动作。参见 pi-example.txt。
- test_replay({id,checks:{send:{path:"ui.reply",op:"eq",expected:"WRONG"}},shrink:true,maxTrials:40})：仅在原计划 record:true、完成且尚未 close 时使用，checks 按需求 ID 替换断言，可省略。记录只保存在内存，每轮最多 8 MiB，宿主应先脱敏。按原采样时间虚拟回放，不执行任何 MCP 动作。样本不足不能推定超时。离线缩减删除动作及其观测组，重验条件和依赖；reduced 是能解释记录中失败的子序列，并不证明真实环境删除这些操作仍失败。真实缩减另用 test_shrink。
- 需求 requires:["draft","clear"] 要求先前均已验证，动作 after:"clear" 要求紧接最近通过的需求。断言支持 label 和 severity（warning/error/critical，均会判失败）。reason 返回路径及语义信息，默认隐藏值。只有显式加入 spec.disclose 的非敏感标量路径才显示实际值和预期值，字符串截断到 128 字符。响应仍需按敏感数据处理。

隔离测试计划示例，给 test_campaign 的 spec。宿主提供 snapshot、type、clear 和 resetFixture 白名单实现。每次 type 后 snapshot 必须返回 {empty:false}，重置和清空后返回 {empty:true}。

```json
{
  "record":true,
  "observe":[{"key":"ui","tool":"snapshot","args":{}}],
  "requirements":[
    {"id":"draft","goal":"输入草稿","actions":[{"tool":"type","args":{"text":"A"},"replaySafe":true},{"tool":"type","args":{"text":"B"},"replaySafe":true}],"check":{"path":"ui.empty","op":"eq","expected":false}},
    {"id":"clear","goal":"清空","requires":["draft"],"actions":[{"tool":"clear","args":{},"after":"draft","replaySafe":true}],"check":{"label":"清空后为空","path":"ui.empty","op":"eq","expected":true}}
  ]
}
```


## 1.1 探索与时序

兼容 1.0 单条件计划。建议先用只读或隔离环境。以下是 Demo 证据契约，工具名由宿主绑定，不会自动发送。observe 返回 {ui:...} 中的内层对象（例如界面适配器返回 {empty:true,reply:"..."}），网络适配器只统计当前轮次的后端请求。宿主负责排除历史回复，不能把输入回显当成答案。

```json
{
  "budget":100,
  "observe":[{"key":"ui","tool":"readChat","args":{}},{"key":"net","tool":"readTurn","args":{}}],
  "statePaths":["ui.empty","ui.busy","net.count"],
  "always":[{"path":"net.count","op":"lte","expected":1}],
  "requirements":[{
    "id":"L1","goal":"单次提交，后端接收并得到正确助手回复",
    "actions":[{"tool":"sendOnce","args":{"text":"你好，请只回复 TEST_OK"},"when":{"path":"ui.empty","op":"eq","expected":true}}],
    "check":[{"path":"net.count","op":"eq","expected":1},{"path":"net.status","op":"eq","expected":200},{"path":"ui.reply","op":"eq","expected":"TEST_OK"},{"path":"ui.busy","op":"eq","expected":false}],
    "withinMs":15000,"pollMs":400,"holdMs":800
  }]
}
```

- check 和 when 数组取 AND。withinMs 从动作派发时按单调时钟计时，包含执行和读取耗时，优先于 retries。宿主须在读取前等待 next.waitMs（毫秒），提前提交会被拒绝。holdMs 要求连续采样通过，中途失败重新计时。每轮检查 always，无法发现采样间瞬态。逾期在下一次提交时判定，宿主需另设 MCP 调用超时。
- explore:true 在需求已满足后继续试当前节点未走过的 repeatable 动作，不自动回溯。statePaths 忽略时间戳等噪声，仅影响图，不影响断言。test_report.graph 包含节点、迁移和动作引用，action:null 表示等待期间状态变化。coverage 是已发现及尝试的状态动作对，非全局覆盖率。状态哈希每次会话独立加密钥。
- 动作可加 "choices":{"path":"ui.enabled","arg":"target","allow":["搜索","清空"]}，从观测数组和白名单的交集生成参数；或 "boundary":{"arg":"size","kind":"integer","min":1,"max":8} 配合 repeatable:true 生成上下界及相邻值。text 类型按长度生成，另含空串、空格、Unicode。驱动须验证并使用 next.args；禁止透传任意脚本。不同预期分开定义需求。
- 设置服务环境变量 TEST_SCHEDULER_EVIDENCE_DIR 后，属性失败时写入 <id>.json，test_report.evidenceSaved 标示结果。只保存类型、条件索引、判断、计时、编号和状态摘要，不保存输入、实际值、错误文本。运行中的 next.args 和内存报告不是脱敏文件。
- 仅隔离环境中，对所有参与动作均声明 replaySafe:true 的失败计划调用 test_shrink({id,reset:{tool:"fixtureReset",args:{}},maxTrials:20})。用返回的新 id 继续 test_step 循环；每次 phase:reset 必须实际重置成功后提交 data:{reset:true}，其余阶段同普通测试。先复现原失败，再分块删除，直到单步删除也不能复现或达到试验预算。reduced 返回原计划的需求 id、动作 index、变体 variant（从零开始），不是全局最短保证。每轮各有原计划 budget；不要对真实消息发送、支付等操作启用。关闭原任务和缩减任务需各调用一次 test_close。

本地包安装：`npm install -g ./auto-scheduler-1.4.0.tgz`。MCP 命令 `auto-scheduler`，参数为空；Windows 宿主不能直接启动 .cmd 时使用 `node`，参数为 `npm root -g` 输出目录下的 `auto-scheduler/index.js` 绝对路径。更新后重启宿主。卸载：`npm uninstall -g auto-scheduler`。

Node.js 22+，stdio。Windows、macOS、Linux 使用同一入口。在本目录执行 `npm ci`、`npm test`。宿主中注册服务名 `auto_scheduler`，command 为 `node`，args 为 `["/absolute/path/auto-scheduler/index.js"]`（Windows 可用 `C:/.../index.js`）。保持同一服务进程。未自动修改宿主配置。

## Pi 使用

1. 用 codemode 的 `api` 确认实际工具名和返回结构。在隔离测试页面打开待测应用。
2. 按 `pi-example.txt` 编写 codemode 函数体，替换页面文案和已批准的 driver。示例只演示帮助面板，不会自动执行。宿主负责识别下游业务失败、超时和脱敏；按实际 run_script 输出补充失败判断。不要动态执行模型提供的 JS。
3. 将验收标准拆成独立需求，每个 id 一个可观测结果。需要全覆盖的边界值各建一个 id。actions 是候选而不是顺序；多步流程用 when 限制前置状态，或将固定步骤封装成一个 run_script。观察器必须只读。
4. `test_plan({spec})` 返回 next。执行白名单调用，`test_step({id,token,data})` 提交结果，失败传 `data:null,error:"..."`。重复 token 被拒绝。中断后 `test_report({id})` 查看状态，写操作结果不明时不要重新派发。`test_close({id})` 释放内存。最多 32 个会话，不跨重启保存。

## .NET 与浏览器联合验证

在 drivers 中将 `orderState` 绑定到实际 dotnet-host 只读工具，`orderView` 绑定到 CDP 页面提取，均返回 `{totalCents:1234,ready:true}` 这样的最小 JSON。`refresh` 绑定到刷新测试订单视图的动作。下面的别名不是实际 MCP 工具名。

```json
{
  "observe":[{"key":"ui","tool":"orderView","args":{}},{"key":"server","tool":"orderState","args":{}}],
  "always":[{"path":"server.totalCents","op":"gte","expected":0}],
  "requirements":[{"id":"R1","goal":"刷新后订单金额一致","actions":[{"tool":"refresh","args":{},"when":{"path":"server.ready","op":"eq","expected":true}}],"check":{"path":"ui.totalCents","op":"eq","otherPath":"server.totalCents"},"retries":2}]
}
```

每轮完整观察后检查 always，再检查当前需求。支持 eq、contains、gte、lte；点路径缺失不满足条件。retries 只重采样，不重发动作，不代表秒数。跨服务采样非原子。优先未覆盖需求，再选当前状态下访问少的动作，seed 打破平局。已通过需求仅允许显式 repeatable:true 的安全动作再次参与。默认 budget 50 次下游调用，耗尽或无可用动作返回 incomplete。passed 只说明每项至少一次满足，不代表全部候选路径已测。轨迹记录状态摘要与动作索引，不是完整回放文件。调度器不自行连接下游或解析自然语言。