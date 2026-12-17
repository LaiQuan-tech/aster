/**
 * 讀取並行化（2026-12-16，稽核 H6／H7）：把彼此沒有依賴的**純讀取**先一起發出去，呼叫端再
 * **照原本的順序**逐一 `await`、照原本的順序處理結果。
 *
 * 為什麼不用 `Promise.all`：Promise.all 會丟出「時間上最先失敗」的那個錯誤；照原順序 await 則丟出
 * 「原本程式順序裡第一個失敗」的錯誤，fallback（缺欄位退回舊欄位集）、4xx 回應的優先序、錯誤訊息都和
 * 序列版一致。排在後面的查詢若比前面的先失敗、而前面的還沒 await 到，先掛的空 catch 讓它不會變成
 * unhandledRejection；之後 await 同一個 promise 仍會拿到原本的錯誤。
 *
 * ⚠️ 只能用在純讀取。寫入（insert／update／upsert／delete、寄信、通知）一律照原順序序列執行，
 * 不可放進來——提早發出的讀取在前面失敗時仍會跑完，只有讀取才沒有副作用。
 */
export function early<T>(work: () => PromiseLike<T>): Promise<T> {
  // async IIFE：同步執行到第一個 await（查詢立刻發出）；work() 同步丟錯也會變成 rejection。
  const p = (async () => await work())()
  p.catch(() => {})
  return p
}
