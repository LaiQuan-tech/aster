import { describe, expect, it } from "vitest";
import { makeEmpNameLookup, sortByEmpName } from "../payroll-emp-name";
import { rosterLabel } from "../payroll-month-api";

type Emp = { id: string; name: string; emp_no: string | null };
type Ro = { employeeId: string; empNo: string | null; employeeName: string };

/** 舊版（改前 page.tsx 的 empName 與 ledgerRows 排序）照抄。 */
function oldEmpName(employees: Emp[], roster: Ro[] | undefined) {
  return (id: string) => {
    const e = employees.find((x) => x.id === id);
    if (e) return e.emp_no ? `${e.emp_no} · ${e.name}` : e.name;
    const r = roster?.find((x) => x.employeeId === id);
    return r ? rosterLabel(r as never) : id.slice(0, 8);
  };
}

const employees: Emp[] = [
  { id: "e1", name: "王小明", emp_no: "A002" },
  { id: "e2", name: "李大華", emp_no: null },
  { id: "e3", name: "陳一", emp_no: "A001" },
  { id: "e1", name: "重複的王", emp_no: "Z" },
  { id: "e7", name: "林同名", emp_no: null },
  { id: "e8", name: "林同名", emp_no: null },
];
const roster: Ro[] = [
  { employeeId: "e1", empNo: "X", employeeName: "roster王" },
  { employeeId: "e9", empNo: "A009", employeeName: "離職者" },
  { employeeId: "e10", empNo: null, employeeName: "沒工號" },
  { employeeId: "e9", empNo: "B", employeeName: "重複" },
];
const ids = ["e1", "e2", "e3", "e7", "e8", "e9", "e10", "1234567890abcdef", ""];

describe("makeEmpNameLookup／sortByEmpName：與舊版 find 寫法逐字相同", () => {
  it("每個 id 的顯示名稱相同（含重複 id、沒工號、只在 roster、都沒有）", () => {
    for (const [emps, ro] of [[employees, roster], [employees, undefined], [[], roster], [[], undefined]] as const) {
      const a = oldEmpName([...emps], ro ? [...ro] : undefined);
      const b = makeEmpNameLookup(emps, ro);
      for (const id of ids) expect(b(id), id).toBe(a(id));
    }
  });

  it("工資清冊排序結果（含同名穩定順序）相同", () => {
    const slips = [...ids, "e8", "e7", "e3", "e9"].map((employee_id, i) => ({ id: `s${i}`, employee_id }));
    const a = oldEmpName(employees, roster);
    const old = [...slips].sort((x, y) => a(x.employee_id).localeCompare(a(y.employee_id)));
    expect(sortByEmpName(slips, makeEmpNameLookup(employees, roster)).map((s) => s.id)).toEqual(old.map((s) => s.id));
  });
});
