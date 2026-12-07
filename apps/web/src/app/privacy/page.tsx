import type { Metadata } from "next";
import { LEGAL_ADDRESS, LEGAL_COMPANY, LegalList, LegalPage, LegalSection } from "@/components/LegalPage";

export const metadata: Metadata = { title: "隱私權政策｜亞斯特設計顧問" };

export default function PrivacyPage() {
  return (
    <LegalPage title="隱私權政策">
      <p>
        {LEGAL_COMPANY}（以下稱「本公司」）依《個人資料保護法》蒐集、處理及利用個人資料。本政策說明本公司的數位化系統
        （員工端與後台，以下稱「本系統」）及本公司 LINE 官方帳號，如何處理您的個人資料。
      </p>

      <LegalSection heading="一、適用對象">
        <LegalList
          items={[
            "本公司員工、到職前的應徵者與離職員工（以下稱「員工」）。",
            "透過本公司 LINE 官方帳號傳送訊息或檔案的人，包括員工、客戶與合作廠商（以下稱「LINE 使用者」）。",
          ]}
        />
      </LegalSection>

      <LegalSection heading="二、蒐集目的">
        <LegalList
          items={[
            "人事管理：出勤、請假、加班、排班、簽核、考核與公告。",
            "薪資與福利：薪資計算與發放、勞健保與勞退、所得扣繳、獎金與費用報銷。",
            "專案與財務行政：專案、合約、請款、放款與文件管理。",
            "資訊安全與稽核：帳號管理、存取紀錄、操作稽核與資料備份。",
            "LINE 官方帳號：接收、保存與備份您傳送給本公司的訊息與檔案，以處理業務往來。",
          ]}
        />
      </LegalSection>

      <LegalSection heading="三、蒐集的個人資料類別">
        <p>
          <strong>員工：</strong>
          姓名、員工編號、身分證統一編號、出生日期、聯絡方式（電話、Email、地址）、緊急聯絡人、眷屬資料（辦理健保與扣繳所需）、
          銀行帳戶、薪資與扣繳資料、出勤與打卡紀錄（含打卡當下的位置驗證結果）、請假與簽核紀錄、考核資料，以及您上傳的附件與照片。
        </p>
        <p>
          <strong>LINE 使用者：</strong>
          LINE 提供的使用者識別碼、顯示名稱、所在群組名稱，以及您傳送的訊息、檔案、圖片、影片與語音，和傳送時間。
          本公司不會取得您的 LINE 密碼或通訊錄。
        </p>
      </LegalSection>

      <LegalSection heading="四、利用期間、地區、對象及方式">
        <LegalList
          items={[
            "期間：在職期間及離職後依勞動、稅務等法令規定的保存年限內（例如出勤與薪資紀錄依《勞動基準法》保存五年）；LINE 傳送的檔案在業務往來所需期間內保存。法令沒有規定的，在蒐集目的消失後刪除或停止利用。",
            "地區：臺灣，以及下列服務提供者的資料中心所在地。",
            "對象：本公司內依職務需要的人員；勞動部、勞保局、健保署、國稅局等依法應提供的機關；薪轉銀行。",
            "方式：以電子方式自動或人工處理，並依職務權限控管誰能存取。",
          ]}
        />
      </LegalSection>

      <LegalSection heading="五、委託處理的服務提供者">
        <p>本系統使用下列服務代為儲存或傳遞資料，本公司仍負監督責任：</p>
        <LegalList
          items={[
            "Supabase（資料庫與檔案儲存，資料中心位於日本東京）。",
            "Vercel（網站與 API 主機）。",
            "Resend（寄送系統通知與薪資單 Email）。",
            "LINE（官方帳號訊息收發）。",
            "Google Gemini（系統內 AI 小幫手功能；僅在您使用該功能時傳送相關內容）。",
          ]}
        />
        <p>LINE 傳送的檔案會先暫存在雲端，複製到本公司自有的檔案伺服器（NAS）後，雲端的暫存檔會在約 7 日後刪除。</p>
      </LegalSection>

      <LegalSection heading="六、資料安全">
        <LegalList
          items={[
            "所有連線皆以 HTTPS 加密傳輸。",
            "依職務設定存取權限：薪資、獎金等資料只有經授權的人員看得到。",
            "重要資料的新增、修改與刪除留有稽核紀錄。",
            "檔案存放在不公開的儲存空間，下載連結為短時效。",
          ]}
        />
      </LegalSection>

      <LegalSection heading="七、您的權利">
        <p>依《個人資料保護法》第 3 條，您可以就您的個人資料向本公司請求：</p>
        <LegalList items={["查詢或請求閱覽", "請求製給複製本", "請求補充或更正", "請求停止蒐集、處理或利用", "請求刪除"]} />
        <p>
          員工可以在本系統「我的資料」查看與申請修改。如果您請求停止利用或刪除，但該資料是依法令必須保存或履行勞動契約所必要的，
          本公司可能無法完全照辦，會向您說明原因。LINE 使用者如不希望本公司保存您傳送的檔案，請勿傳送，或來信請求刪除。
        </p>
      </LegalSection>

      <LegalSection heading="八、不提供資料的影響">
        <p>
          員工如不提供辦理薪資、勞健保或扣繳所需的資料，本公司可能無法完成相關作業。LINE 使用者可以自由選擇是否傳送訊息或檔案。
        </p>
      </LegalSection>

      <LegalSection heading="九、Cookie 與瀏覽器儲存">
        <p>本系統只使用維持登入狀態與記住您的設定（例如「記住帳號」）所需的 Cookie 與瀏覽器儲存，不用於廣告或追蹤。</p>
      </LegalSection>

      <LegalSection heading="十、政策修訂">
        <p>本公司得視法令或業務需要修訂本政策，修訂後公告於本頁並更新生效日。</p>
      </LegalSection>

      <LegalSection heading="十一、聯絡我們">
        <p>
          如有個人資料相關問題或要行使上述權利，請洽本公司人事行政窗口：
          <br />
          {LEGAL_COMPANY}
          <br />
          地址：{LEGAL_ADDRESS}
        </p>
      </LegalSection>
    </LegalPage>
  );
}
