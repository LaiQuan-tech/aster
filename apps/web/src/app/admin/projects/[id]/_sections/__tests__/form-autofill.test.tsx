/** 專案頁自動帶入（換客戶、新增文件、負責人帶部門）與新增專案表單的進階區。全部假資料。 */
import { act, useState } from "react"
import { expect, it, vi } from "vitest"
import { installMiniDom, mount, propsOf, type Mounted } from "@/test-utils/mini-dom"
import { applicationSheetDraftOf, type ApplicationSheetDraft } from "@/lib/project-application-sheet"
import { applicationSheetPlan } from "@/lib/project-application-sheet-save"
import type { Client, ProjectDetail } from "@/lib/projects-ext-api"
import type { DocType, OurRole } from "@/lib/projects-api"

const h = vi.hoisted(() => ({ createContract: vi.fn() }))
vi.mock("@/lib/projects-api", async (o) => ({ ...(await o<object>()), createContract: h.createContract }))
vi.mock("@/lib/option-lists-api", async (o) => ({ ...(await o<object>()), useOptionList: () => ({ items: [], loading: false, error: null, reload() {} }) }))
// 員工挑選器用到 setCustomValidity／portal，極小 DOM 沒有；換成一顆直接選 e1 的按鈕。
vi.mock("@/components/EmployeeCombobox", () => ({
  EmployeeCombobox: ({ onChange }: { onChange: (id: string) => void }) => <button data-pick-lead="" onClick={() => onChange((globalThis as { pickLead?: string }).pickLead ?? "e1")}>選負責人</button>,
}))

installMiniDom()
const { ApplicationSheet } = await import("../ApplicationSheet")
const { ContractsCard } = await import("../ContractsCard")
const { ProjectSettingsCard } = await import("../ProjectSettingsCard")
const { ProjectApplicationForm } = await import("../../../_components/ProjectApplicationForm")

const client = (id: string, name: string, extra: Partial<Client>) => ({
  id, name, category: null, taxId: null, phone: null, fax: null, invoiceAddress: null, contactName: null, contactPhone: null, email: null,
  invoiceType: null, paymentMethod: null, closingDay: null, paymentDay: null, note: null, ...extra,
}) as Client
const A = client("a", "測試客戶甲", { closingDay: "每月 5 日", paymentDay: "次月 1 日" })
const B = client("b", "測試客戶乙", { closingDay: "每月 25 日", paymentDay: "次月 20 日" })
const project = {
  id: "p1", name: "測試工程", code: null, status: "active", openedOn: "2026-10-01", deptId: null, leadEmpId: null, clientId: "a", client: A,
  kind: "change", parentProjectId: null, designScope: [], invoiceType: null, paymentMethod: null, closingDay: "每月 5 日", paymentDay: "月底", otherExpenses: 0, engineers: {}, companyId: null,
} as unknown as ProjectDetail

const input = (m: Mounted, match: (label: string) => boolean) => m.all((n) => match(n.attrs["aria-label"] ?? n.attrs.placeholder ?? ""))[0]!
const change = (node: ReturnType<typeof input>, value: string) => act(async () => void propsOf(node).onChange({ target: { value } }))

it("換客戶：仍是舊客戶預設的換掉、人改過的保留；換回原客戶沒有任何修改", async () => {
  let latest!: ApplicationSheetDraft
  function Host() {
    const [draft, setDraft] = useState(() => applicationSheetDraftOf(project, []))
    latest = draft
    return (
      <ApplicationSheet project={project} canFinance showProfit money={null} billings={[]} subcontracts={[]} contracts={[]} companies={[]} vendors={[]}
        disciplines={[]} clients={[A, B]} draft={draft} onDraftChange={setDraft} />
    )
  }
  const dirty = () => applicationSheetPlan({ project, canFinance: true, canEditClient: true, disciplines: [], client: A, money: null, contracts: [], billings: [], subcontracts: [], vendors: [], billingShares: null }, latest).dirtyCount
  const m = await mount(<Host />)
  expect(dirty()).toBe(0)
  const name = () => input(m, (l) => l === "客戶")
  const pickClient = async (label: string) => {
    await act(async () => void propsOf(name()).onFocus({}))
    const opt = m.all((n) => n.attrs.role === "option" && n.textContent.includes(label))[0]!
    await act(async () => void propsOf(opt).onClick({}))
  }
  await pickClient("不指定客戶")
  expect(latest).toMatchObject({ clientId: "", closingDay: "每月 5 日" })
  await pickClient("測試客戶乙")
  expect(latest).toMatchObject({ clientId: "b", closingDay: "每月 25 日", paymentDay: "月底" })
  await pickClient("測試客戶甲")
  expect(latest).toMatchObject({ clientId: "a", closingDay: "每月 5 日", paymentDay: "月底" })
  expect(dirty()).toBe(0)
  await m.unmount()
})

it("新增文件：打開就帶名稱、對方；換類型跟著換；每種類型簽訂日都留空並送 null", async () => {
  h.createContract.mockResolvedValue({})
  function Host() {
    const [docType, setDocType] = useState<DocType>("quotation")
    const [role, setRole] = useState<OurRole>("contractor")
    const [title, setTitle] = useState("")
    const [other, setOther] = useState("")
    const [amount, setAmount] = useState("")
    const [signed, setSigned] = useState("")
    const [copies, setCopies] = useState("1")
    const [note, setNote] = useState("")
    const [show, setShow] = useState(false)
    return (
      <ContractsCard projectId="p1" project={project} contracts={[]} scansByContract={new Map()} cDocType={docType} setCDocType={setDocType} cOurRole={role} setCOurRole={setRole}
        cTitle={title} setCTitle={setTitle} cCounterparty={other} setCCounterparty={setOther} cAmount={amount} setCAmount={setAmount} cSignedOn={signed} setCSignedOn={setSigned}
        cCopies={copies} setCCopies={setCopies} cContentNote={note} setCContentNote={setNote} noteDrafts={{}} setNoteDrafts={() => {}} canSeeContractDocs={false}
        savingContract={false} setSavingContract={() => {}} showAddForm={show} setShowAddForm={setShow} contractFileRef={{ current: null }} pendingContractId={{ current: null }}
        removeDoc={async () => {}} error={null} setError={() => {}} load={async () => {}} />
    )
  }
  const m = await mount(<Host />)
  const button = (text: string) => m.all((n) => n.nodeName === "BUTTON" && n.textContent === text)[0]!
  await act(async () => void propsOf(button("＋ 新增文件")).onClick({}))
  const kind = m.all((n) => n.nodeName === "SELECT")[0]!
  const signedOn = () => m.all((n) => n.nodeName === "INPUT").map(propsOf).find((p) => (p.type as unknown) === "date")!.value
  for (const type of ["quotation", "change_order", "contract"]) {
    await change(kind, type)
    expect(signedOn()).toBe("")
  }
  await act(async () => void (await propsOf(button("新增文件")).onClick({})))
  expect(h.createContract.mock.calls[0]![1]).toMatchObject({ docType: "contract", title: "合約書", counterparty: "測試客戶甲", signedOn: null })
  expect(signedOn()).toBe("") // 存完接著新增下一份也不預設
  await m.unmount()
})

const employees = [{ id: "e1", name: "測試員工", emp_no: null, dept_id: "d1" }, { id: "e2", name: "測試員工二", emp_no: null, dept_id: "d2" }] as never[]
const departments = [{ id: "d1", name: "測試部" }, { id: "d2", name: "另一部" }] as never[]

it("專案設定：選負責人時部門空白才一起帶", async () => {
  const save = vi.fn(async () => {})
  const pickLead = async (deptId: string | null, leadEmpId: string | null = null) => {
    const m = await mount(<ProjectSettingsCard project={{ ...project, deptId, leadEmpId } as ProjectDetail} depts={departments} emps={employees} parentChoices={[]} canEdit saveProjectField={save} error={null} />)
    await act(async () => void propsOf(m.all((n) => "data-pick-lead" in n.attrs)[0]!).onClick({}))
    await m.unmount()
  }
  await pickLead(null)
  expect(save).toHaveBeenLastCalledWith({ leadEmpId: "e1", deptId: "d1" })
  await pickLead("d2")
  expect(save).toHaveBeenLastCalledWith({ leadEmpId: "e1" })
  await pickLead("d2", "e2") // 仍是前一位負責人的部門也不動
  expect(save).toHaveBeenLastCalledWith({ leadEmpId: "e1" })
})

it("新增專案：進階預設收起；改開案日歸屬年度跟著換；選負責人帶部門", async () => {
  const m = await mount(
    <ProjectApplicationForm clients={[]} companies={[]} departments={departments} employees={employees} vendors={[]} disciplines={[]} mainProjects={[]} vatRate={0.05}
      canFinance canBonus saving={false} apiError={null} onSubmit={async () => {}} onCreateClient={async () => A} />,
  )
  const advanced = m.all((n) => n.attrs["data-testid"] === "new-project-advanced")[0]!
  expect(advanced.hasAttribute("open")).toBe(false)
  for (const label of ["專案序號", "設計面積", "審迄還款", "獎金池總額"]) expect(advanced.textContent).toContain(label)
  await change(input(m, (l) => l === "開案日期"), "2031-01-05")
  expect(m.all((n) => n.nodeName === "INPUT").map(propsOf).filter((p) => String(p.max) === "2100").map((p) => p.value)).toEqual(["2031"])
  await act(async () => void propsOf(m.all((n) => "data-pick-lead" in n.attrs)[0]!).onClick({}))
  expect(String(propsOf(input(m, (l) => l === "所屬部門")).value)).toContain("測試部")
  // 清空再填：年度與部門仍跟著換；人改過的不動。
  const year = () => m.all((n) => n.nodeName === "INPUT").find((n) => String(propsOf(n).max) === "2100")!
  await change(input(m, (l) => l === "開案日期"), "")
  await change(input(m, (l) => l === "開案日期"), "2032-01-05")
  expect(propsOf(year()).value).toBe("2032")
  await change(year(), "2030")
  await change(input(m, (l) => l === "開案日期"), "")
  await change(input(m, (l) => l === "開案日期"), "2033-01-05")
  expect(propsOf(year()).value).toBe("2030")
  const pick = async (id: string) => {
    ;(globalThis as { pickLead?: string }).pickLead = id
    await act(async () => void propsOf(m.all((n) => "data-pick-lead" in n.attrs)[0]!).onClick({}))
    delete (globalThis as { pickLead?: string }).pickLead
  }
  const deptIs = (name: string) => String(propsOf(input(m, (l) => l === "所屬部門")).value).includes(name)
  await pick("")
  await pick("e2")
  expect(deptIs("另一部")).toBe(true)
  const code = m.all((n) => n.attrs.placeholder === "留空由系統自動產生")[0]!
  await change(code, "T-1")
  expect(advanced.hasAttribute("open")).toBe(true)
  await m.unmount()
})
