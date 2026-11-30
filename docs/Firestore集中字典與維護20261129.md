# Firestore 集中字典與維護

本次使用者已確認統一字典並進行開發，快取有效期為1小時。程式、資料、驗證與部署狀態分開記錄；本文件不是雲端程式已發布的證明。

## 資料位置及目前狀態

DEV、PRD各自在原有Firestore資料庫使用 `translationDictionary` collection，彼此隔離，不建立跨環境共用資料庫。DEV已初始化28筆詞條及一份 `_meta`，2026-11-30 發布翻譯worker `translationworker-00003-dey` 並接收100%流量。PRD 已由 DEV 驗收版搬移相同的28筆詞條與 `_meta`（revision 1），並發布 `translationworker-00003-koz` 接收100%流量。

| kind | 初始內容 | 適用模式 |
|---|---|---|
| mapping | Fuconn ↔ 阜康 | 中英雙向 |
| name | Alex、Mira、Wei、Kumar、Kumaran、Shan、Niranjan、Eric、Kash、X Mold | 中英，原樣保留 |
| trade | CNF、C&F、CFR、CIF、FOB、EXW、FCA、FAS、CPT、CIP、DAP、DPU、DDP、DDU、FIBC | 中英，原樣保留 |
| phrase | mít color | 中英及中越，原樣保留 |
| local | Fine → 好的。 | 英→繁中，僅整則短句及有限句尾標點 |

初始化來源是 `functions/config/translation-dictionary.seed.json`。它只供初始化及低階離線相容測試；新應用入口強制使用Firestore snapshot，缺表或讀取失敗不回退種子或dotenv。既有dotenv人物與Wei提及映射保留原樣；新入口的保留名稱改由name詞條提供，原生提及身分設定另循既有機制。

## 詞條格式

每份詞條文件使用穩定ID，共通欄位為 `kind`、`enabled`（boolean）及 `modes`（陣列）。目前name、trade、mapping、local只允許 `["zh-en"]`；phrase可指定 `zh-en`、`zh-vi`或兩者。允許選填 `note`；`updatedAt`由維護工具寫入。

- mapping：`en`、`zh`。
- name／trade／phrase：`text`。
- local：`source`、`target`、`sourceLanguage`、`targetLanguage`。目前語言方向為en與zh-TW互譯，匹配完整訊息；原樣保護範圍優先，不把問句Fine?套成Fine。

資料不接受任意regex、程式碼或引擎設定。文字不可空白、換行、控制字元或HTML標籤；每欄最多160個UTF-16單位，整表最多500筆、文字總長32,000。相同模式中可匹配來源的衝突整表拒絕，不用文件排列順序決定結果。

同collection中的 `_meta` 包含 `schemaVersion:1`、`state:"ready"`、正整數 `revision`、`entryCount`及 `updatedAt`。缺meta、版本/數量不符、壞資料均拒絕載入。合法meta＋零詞條，以及全部disabled都有效；不把它們當缺資料補入舊詞。

## 快取及翻譯契約

每個執行個體首次需要翻譯時完整讀取一次collection，驗證後存成不可變snapshot，從讀取起點計1小時有效期；沒有訊息時不定期讀取，過期後下一則翻譯才刷新。新增、修改、停用詞條後，既有個體最多約1小時後的下一則翻譯套用；新個體立即讀取最新表。

同一則翻譯由NMT、local短句、Sol評審、必要重譯及解碼共用一份snapshot，途中不混版。快取過期後刷新失敗不沿用stale、不延長TTL，沿既有故障🚧；讀取共用原收件期限，逾期續作不得發布快取，不新增重試或重置40／50秒界線。

原生mention、網址/Email、代碼、明確copy-exact仍優先。collector與次數/段落檢查採一致詞界，字典名稱替換後補必要英文空白並修正提及UTF-16位置。phrase的有限水平空白還原只適用完整唯一的純片語範圍；與native、code、trade、name、copy-exact合併時不放寬。

## 維護方式

使用Node22及已隔離的專案ADC，先完成 `functions` 建置。`functions/scripts/translation-dictionary.mjs` 提供 `validate`、`list`、`init`、`put`、`disable`。雲端操作必須明確指定 `--project` 與 `--credentials`；Firestore管理權限沿用既有IAM，不新增公開後台。

所有修改預設dry-run，附 `--execute` 才寫入。`init` 只允許空collection，一個交易建立種子及metadata；已有任何文件就停止，不覆寫。`put`／`disable` 需提供讀到的 `--expected-revision`；工具在交易內重讀整表、驗證新表、只寫目標文件及metadata，revision不符即拒絕。PRD實寫另需 `--allow-production`，執行前仍須有該次正式資料變更授權。

```powershell
# 在專案根目錄執行；$node22、$devAdc設為已確認的Node22及DEV ADC絕對路徑。
& $node22 functions/scripts/translation-dictionary.mjs --mode=list --project=line-auto-translate-bot-dev "--credentials=$devAdc"

# term.json是一份詞條的欄位，不含文件ID。例如：
# {"kind":"mapping","enabled":true,"modes":["zh-en"],"en":"Newco","zh":"新科"}
# 先以list得到當前revision，再將下例1換成實際值。
& $node22 functions/scripts/translation-dictionary.mjs --mode=put --id=mapping-newco --file=term.json --expected-revision=1 --project=line-auto-translate-bot-dev "--credentials=$devAdc"
# 核對dry-run後，同命令加 --execute 才寫入。

# 停用亦先預演，提供最新revision；不刪除歷史詞條。
& $node22 functions/scripts/translation-dictionary.mjs --mode=disable --id=mapping-newco --expected-revision=2 --project=line-auto-translate-bot-dev "--credentials=$devAdc"
```

不要繞過維護指令只改詞條而不更新metadata；同revision出現行為資料漂移會被拒絕。若寫入時網路中斷而無法確認是否提交，先list核對revision，不直接重送。

## 驗證與發布界線

證據索引：`.local/firestore-dictionary-20261129/`。候選來源及檢查以freeze與實際日誌為準；初始seed標點正規化自撞的FAILED保留，修正不重置NMT清單。獨立驗證需使用當前凍結應用路徑真正呼叫DEV NMT，共用每輪10,000碼點清單；Sol與LINE用替身，人工手機另列。

後續發布前須先以目標環境維護工具驗證字典ready、詞條及revision，再使用既有隔離封裝/部署guard。未準備PRD字典前不得發布強制讀取字典的新程式；DEV→PRD同應用產物沿用有效證據，環境資料準備與手機驗收另按有效授權處理。

最終本機候選 `firestore-dictionary-20261129-c3` 字典功能範圍獨立驗證通過：型別、79檔2,517項應用及建置通過；92工具沿用c2完整證據，修正後補受影響檢查。verifier的9組離線複驗與5筆當前真DEV NMT（766碼點）完成，來源/lib/snapshot/提及位置及完整回覆已核對，F-FSD-01混合範圍空白放寬、F-FSD-02暖快取顯式期限漏檢均結案。實際API腳本與DEV初始化由主Agent執行，verifier獨立設計並評閱。

最初live擷取腳本在第4筆translate分支漏記restored而退出，原4筆實際NMT回應與FAIL保留；remaining腳本只補第5筆，沒有重送。五筆不能宣稱語意全面通過：停用phrase後的一般越→中NMT原始回覆增加「在上面」位置關係，列OOS-NMT-01／Medium／OPEN，屬字典功能外NMT品質觀測；既有native名稱與英文黏合及標點空白Low亦保留。上述屬本機開發驗證，Sol與LINE採替身。


2026-11-30 依使用者指示部署 DEV。隔離包沿用c3已驗證來源與建置，Firebase標準預檢通過，452個雲端來源檔案逐SHA一致。DEV現行翻譯worker的專案、私有Invoker、Eventarc、資源設定及Secret綁定已核對，並以runtime服務帳號讀回字典revision 1共28筆。Webhook合法簽章空事件回200，Eventarc空任務完成且清除暫存內容。使用者回覆「測試 OK」，DEV 手機驗收通過。發布證據存 `.local/firestore-dictionary-20261129/` 的 dev-after-summary.json、dev-source-comparison.json 及 dev-runtime-dictionary-read.json。


2026-11-30 使用者確認 DEV 測試 OK，並授權發行 PRD 包括資料庫。先核對 PRD 字典集合為空，再從 DEV 讀取經驗收的字典，以單一交易建立28筆詞條及 `_meta`，回讀 revision 1 與 DEV 指紋相同。正式發行沿用 DEV 的740個封裝應用檔與原 PRD 環境設定，通過專案、Secret、Eventarc、身分、部署及資料檢查。PRD 翻譯 worker `translationworker-00003-koz` Ready／100%，排除環境設定檔後，451個雲端來源與 DEV及封裝清單雜湊一致。PRD Webhook GET／錯誤簽章／合法簽章空事件分別回405／401／200，Eventarc空任務完成且已清除暫存內容。PRD手機翻譯待驗收，OOS-NMT-01仍追蹤。證據 `.local/firestore-dictionary-20261129/` 下 `prd-dictionary-migration.json`、`prd-package-proof.json`、`prd-after-summary.json` 與 `prd-source-comparison.json`。
