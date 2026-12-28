/**
 * 權限總覽裡 HR 的「專案分潤」預設是不可看（「請款與放款」管理員預設可編輯，HR_DISBURSE 僅明示）（packages/rules/permissions.ts）。
 * 這些測試驗的是放款／分潤本身的規則、操作者剛好用 HR，所以在測試租戶明確開權限；
 * 預設擋下 HR 的行為由 permissions 與 share-pct-visibility 的測試負責。
 */
export const HR_DISBURSE = { permissionMatrix: { "finance.disbursements": { hr_admin: "approve" } } } as const
export const HR_SHARE_VIEW = { permissionMatrix: { "projects.profitShare": { hr_admin: "view" } } } as const
