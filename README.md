# LINE 文字翻譯與語音轉文字機器人

在 LINE 群組翻譯文字訊息，支援中英與中越雙向翻譯，也可將語音訊息轉成文字。管理者可依群組選擇翻譯語言，並分別開啟文字翻譯和語音轉文字。

## 將 LINE OA 加入群組

![Auto Translate 使用說明](docs/Auto-Translate-使用說明.png)

1. 在 LINE Official Account Manager 將「接受邀請加入群組或多人聊天室」設為接受。
2. 邀請 LINE OA 加入目標群組。
3. 加入後可重新設為不接受，避免被加入未授權群組。
4. 由授權者先選擇翻譯模式，例如 /中翻英；需要語音辨識時另外輸入 /啟用語音轉文字。也可輸入 `/中英翻譯` 或 `/中越翻譯`。

## 翻譯指令

群組提供下列翻譯與設定指令；`/我的ID` 僅限私訊。群組 `/翻譯設定` 顯示狀態與操作清單，選擇模式後，後續文字與語音翻譯交由對應程序。

| 指令 | 功能 |
|---|---|
| `/中翻英` | 中文→英文，啟用文字翻譯 |
| `/英翻中` | 英文→繁體中文，啟用文字翻譯 |
| `/中英翻譯` | 中文↔英文，啟用文字翻譯 |
| `/中越翻譯` | 中文↔越南文，啟用文字翻譯 |
| `/啟用文字翻譯` | 依目前模式啟用文字翻譯 |
| `/停用文字翻譯` | 停用文字翻譯，保留模式 |
| `/啟用語音轉文字` | 啟用語音辨識；逐字稿依文字翻譯設定處理 |
| `/停用語音轉文字` | 停止下載與辨識，群組語音回覆 👆 |
| `/翻譯設定` | 顯示狀態與操作指令 |
| `/我的ID` | 一對一私訊取得自己的 LINE userId |
| `/翻譯錯誤` | 指定管理者於私訊查詢／回報翻譯案例 |
| `/開啟記錄`、`/關閉記錄` | 指定管理者切換該群組的歷程／品質採集，保留既有資料 |

選擇模式會啟用文字翻譯，但不變更語音開關；任一開關也不變更另一個開關。新聊天室兩項功能預設關閉。

指令前後可以有空白，但指令文字必須完全相同。

群組只有 `LINE_OWNER_USER_ID` 指定的帳號能選擇模式、啟用或停用；任何群組成員都能查詢狀態及設定說明。一般一對一私訊可用 `/我的ID`；各環境指定管理者另可用 `/翻譯錯誤` 查詢／回報案例，其他私訊依既有規則忽略。

## 訊息處理規則

- 模式分別為 `zh-to-en`、`en-to-zh`、`zh-en`、`zh-vi`；沒有模式時使用中英雙向。
- 文字翻譯關閉時，群組文字回覆 👆，語音逐字稿不附翻譯。
- 單向模式對反方向群組文字回覆 👆。文字先排除原生 @ 顯示名稱；文字正文與語音逐字稿皆以含中文視為中文，否則含拉丁字母視為模式中的英文或越南文；語音逐字稿沒有原生 mention metadata。中英混合視為中文，英翻中模式不翻譯此類內容。
- 純數字、符號或 Emoji 的群組文字回覆 👆，不呼叫翻譯服務。
- 群組文字翻譯成功後，若譯文與原文相同（統一全半形相容字元、忽略首尾空白、合併連續空白與換行，並忽略常見標點兩側空白），只回覆 👆 並計為 processed。仍先呼叫翻譯服務，不以英文字母或大寫判斷為代碼；相同譯文不保存失敗記錄。群組語音回覆維持原有行為；私訊不執行翻譯。
- 語音轉文字關閉時，不下載、不辨識，群組語音回覆 👆。
- 語音轉文字開啟時，先辨識逐字稿，再依文字翻譯開關及方向決定是否翻譯。符合條件回覆「逐字稿＋空行＋翻譯」，否則只回覆逐字稿。
- 語音辨識依模式使用繁體中文＋英文，或繁體中文＋越南文。逐字稿中的指令只作為內容，不執行設定變更。
- 群組使用原始 groupId，各群組設定獨立；歷史 user:{userId} 私訊設定保留但不再讀寫。
- 聊天室設定保存在 Firestore `lineTranslationGroups`。新設定為 `textTranslationEnabled`、`audioTranscriptionEnabled`、`translationMode`、`changedBy`、`changedAt`。
- 舊文件的兩個開關若尚未存在，分別沿用舊 `enabled` 值；明確的 true／false 優先。新操作只 merge 更新指定開關，不修改舊 enabled，避免另一項功能的預設狀態被連動。
- 接收任務暫存於lineTranslationJobs，完成／失敗／過期清除bytes與簽章、TTL清理任務；按群組記錄開關另存來源／品質歷程，附件由歸檔worker存私有Storage。失敗紀錄與被拒內容保存依[總覽](docs/系統規則與知識總覽.md)第4、14節，不將被拒譯文當成成功譯文。
- 語音採同步辨識，預設限制為 59 秒與 10 MB；可透過 `MAX_AUDIO_DURATION_MS`、`MAX_AUDIO_BYTES` 調低。
- 文字與逐字稿預設限制為 2,000 個 JavaScript 字元，可透過 `MAX_MESSAGE_LENGTH` 調整。
- 圖片、貼圖、影片與檔案不進入翻譯；已開啟記錄時按歷程規則保存可得資料／LINE附件，不任意抓取外部URL。
- Webhook驗證並入隊成功才回200，DB接收失敗503；worker取得任務後記錄每筆設定／翻譯／LINE結果，同批依序、跨批可並行。持久去重保留，未知模型／投遞結果不接管或盲目補送。
- 翻譯服務失敗或譯文未通過驗證時回覆 🚧、保存失敗記錄並繼續處理其他訊息；不發送未驗證譯文。

## 技術組合

- Firebase Functions第2代／Cloud Run（三服務，Node.js22／TypeScript）
- Eventarc／PubSub：Firestore任務建立事件觸發私有worker
- LINE Messaging API
- Google Cloud Translation API v3 NMT＋Sol評審／必要原文單次重譯；中英nmt-direct-v1，中越獨立保護策略
- Google Cloud Speech-to-Text API v2
- Cloud Firestore
- Vitest

## 本機開發

需求：Node.js 22、Firebase CLI，以及可用的 Firebase／Google Cloud 專案。

```powershell
npm.cmd install --prefix functions
npm.cmd run verify
```

`verify` 會執行型別檢查、測試、建置及工具檢查。

若要使用 Firebase Emulator，複製 `.firebaserc.example` 為 `.firebaserc` 並填入專案 ID，再複製 `functions/.secret.local.example` 為 `functions/.secret.local` 並填入測試憑證：

```powershell
firebase.cmd emulators:start --only functions
```

實際 Secret、`.env*` 與服務帳戶 JSON 金鑰不可提交。

## 部署與維護

DEV 與正式環境各有獨立的 LINE 官方帳號、Google Cloud 專案與 Firestore 資料庫。Webhook 收到訊息後先入隊，再由翻譯服務處理並回覆 LINE。

- 兩環境的字典快取有效期為一小時。新增、修改或停用詞條的方式見 [集中字典與維護](docs/Firestore集中字典與維護20261129.md)。
- 服務版本、上線狀態與驗收結果見 [DEV 發行紀錄](docs/DEV非同步翻譯部署20261117.md) 與 [PRD 發行紀錄](docs/PRD非同步翻譯部署20261117.md)。
- 開工前先讀第 1 節，再依任務查閱相關章節。[系統規則與知識總覽](docs/系統規則與知識總覽.md)
- 歷史變更見 [專案日誌](docs/專案日誌.md)。較早的發行另見 [分支整合](docs/NMT分支整合紀錄.md)、[DEV 品質紀錄](docs/DEV翻譯品質紀錄與錯誤案例回報.md)、[PRD 歷史部署](docs/PRD最新NMT部署20261005.md) 與 [Translation LLM 維運](docs/TranslationLLM正式切換與維運.md)。
