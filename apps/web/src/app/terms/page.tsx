import type { Metadata } from "next";
import Link from "next/link";
import { LEGAL_ADDRESS, LEGAL_COMPANY, LegalList, LegalPage, LegalSection } from "@/components/LegalPage";

export const metadata: Metadata = { title: "服務條款｜亞斯特設計顧問" };

export default function TermsPage() {
  return (
    <LegalPage title="服務條款">
      <p>
        本條款適用於{LEGAL_COMPANY}（以下稱「本公司」）提供的數位化系統（員工端與後台，以下稱「本系統」）及本公司 LINE 官方帳號。
        您登入本系統或使用 LINE 官方帳號，即表示您同意本條款。
      </p>

      <LegalSection heading="一、服務內容">
        <LegalList
          items={[
            "本系統是本公司內部的人事、薪資、專案與行政管理工具，只供本公司員工及經授權的人員使用。",
            "LINE 官方帳號用於本公司與員工、客戶及合作廠商的聯繫，並接收與備份您傳送的訊息與檔案。",
          ]}
        />
      </LegalSection>

      <LegalSection heading="二、帳號與密碼">
        <LegalList
          items={[
            "本系統帳號由本公司開立，只限本人使用，不得借給他人或與他人共用。",
            "請妥善保管密碼。發現帳號遭冒用，請立即通知人事行政窗口並變更密碼。",
            "員工離職時，本公司會停用其帳號。",
          ]}
        />
      </LegalSection>

      <LegalSection heading="三、使用規範">
        <p>使用本系統或 LINE 官方帳號時，您不得：</p>
        <LegalList
          items={[
            "輸入不實資料，或代替他人打卡、申請或簽核。",
            "存取職務權限以外的資料，或試圖繞過系統的權限控管。",
            "將本系統內的資料（特別是他人的個人資料、薪資與公司營業資訊）提供給無權知悉的人。",
            "上傳或傳送含有惡意程式、侵害他人權利或違法的內容。",
            "以自動化程式大量存取本系統，或干擾系統正常運作。",
          ]}
        />
      </LegalSection>

      <LegalSection heading="四、透過 LINE 官方帳號傳送的檔案">
        <LegalList
          items={[
            "您傳送給 LINE 官方帳號的檔案、圖片、影片與語音，會由系統自動保存並備份到本公司的檔案伺服器。",
            "請只傳送您有權提供的檔案。傳送含有他人個人資料的檔案前，請確認已取得當事人同意或有法律依據。",
            "官方帳號的訊息不保證即時有人回覆；緊急事項請另以電話聯繫。",
          ]}
        />
      </LegalSection>

      <LegalSection heading="五、資料與紀錄">
        <p>
          本系統中的出勤、簽核、薪資等紀錄是本公司人事管理的依據。如發現紀錄有誤，請透過系統的申請或更正功能提出，
          或洽人事行政窗口處理。個人資料的處理方式請見
          <Link href="/privacy" className="mx-1 hover:underline" style={{ color: "var(--brand)" }}>
            隱私權政策
          </Link>
          。
        </p>
      </LegalSection>

      <LegalSection heading="六、服務變更與中斷">
        <p>
          本公司得因系統維護、更新或不可抗力暫停或變更服務的全部或一部分，會盡量事先公告。服務中斷期間的出勤或申請，
          請依人事行政窗口的指示補登。
        </p>
      </LegalSection>

      <LegalSection heading="七、違反條款">
        <p>違反本條款的，本公司得暫停或終止您的使用權限；員工另依本公司工作規則處理。</p>
      </LegalSection>

      <LegalSection heading="八、條款修訂與準據法">
        <p>
          本公司得視需要修訂本條款，修訂後公告於本頁並更新生效日。本條款以中華民國法律為準據法，如有爭議，
          以臺灣新北地方法院為第一審管轄法院。
        </p>
      </LegalSection>

      <LegalSection heading="九、聯絡我們">
        <p>
          {LEGAL_COMPANY}
          <br />
          地址：{LEGAL_ADDRESS}
        </p>
      </LegalSection>
    </LegalPage>
  );
}
