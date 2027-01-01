<div dir="rtl">

# הקמת שליטה מרחוק — מדריך חד־פעמי (~5 דקות)

המדריך מקים את הדבר היחיד שהשליטה מרחוק צריכה מחוץ לאפליקציה: **מסד נתונים של Firebase
(Realtime Database)**, שמשמש "תיבת דואר" בין מכשירי המשפחה.

- **חינמי, בלי כרטיס אשראי.** תוכנית Spark של Firebase לא מבקשת אמצעי תשלום, ואין מה לשדרג.
- **מסד הנתונים לא רואה כלום.** כל מה שנכתב אליו מוצפן במפתח שנמצא רק במכשירי המשפחה. מי
  שמחזיק במסד הנתונים — גם אתם, גם Google — רואה תווים חסרי משמעות.
- **אין בו סרטונים, ספרייה, תמונות או חשבונות.** רק הודעות קצרות ומוצפנות: "השהה", "נעל לחצי
  שעה", "אני מנגן עכשיו את…". גם הודעה מוקלטת שתשלחו לילד לא עוברת דרכו: ההקלטה נשמרת
  בדרייב שלכם, ורק המזהה שלה נשלח — מוצפן (ראו "הודעה מוקלטת לילד" בהמשך).

הרקע המלא (איך ההצפנה עובדת, מה זר יכול ומה לא): [REMOTE_CONTROL.md](REMOTE_CONTROL.md).

---

## למי המדריך הזה

| מי אתם | מה לעשות |
|---|---|
| בונים את האפליקציה בעצמכם ומפיצים אותה | שלבים 1–4, ואז **5א**. מי שיתקין את הגרסה שלכם יקבל שליטה מרחוק בלי להקים דבר. |
| משפחה שרוצה מסד נתונים משלה (או שבלשונית כתוב שלא הוגדר מסד נתונים) | שלבים 1–4, ואז **5ב**. |
| בלשונית "שליטה מרחוק" כבר מופיע הכפתור **"הפעלת שליטה מרחוק"** | מסד הנתונים כבר מוגדר. ישר ל**שלב 6**. |

---

## שלב 1 — פרויקט Firebase

1. היכנסו אל [console.firebase.google.com](https://console.firebase.google.com) עם חשבון Google.
2. **Create a project** (או **Add project**) ← שם, למשל `kids-player-remote`.
3. Google Analytics — **לא צריך**; כבו את המתג ← **Create project**.

הפרויקט נוצר בתוכנית **Spark** (החינמית). לא תתבקשו להזין אמצעי תשלום, ואל תשדרגו ל-Blaze.

> זה פרויקט **נפרד** מפרויקט ה-Google Cloud של מפתח ה-YouTube והגיבוי
> ([GOOGLE_CLOUD_SETUP.md](../GOOGLE_CLOUD_SETUP.md)) — בכוונה. אין ביניהם שום קשר, ושום דבר
> שתעשו כאן לא יכול לשבור את הגיבוי.

## שלב 2 — יצירת Realtime Database

1. בתפריט הצד: **Databases & Storage** (בממשק ישן יותר: **Build**) ← **Realtime Database**.
   ⚠️ **לא** "Firestore" — זה מוצר אחר, והאפליקציה לא יודעת לדבר איתו.
2. **Create database**.
3. **מיקום**: בחרו את הקרוב אליכם — לישראל `europe-west1` (בלגיה). אי אפשר לשנות אותו אחר כך.
4. **חוקי אבטחה**: בחרו **Locked mode** (הכול חסום). את החוקים הנכונים מדביקים בשלב הבא.
5. אשרו (**Enable** / **Done**).

> בתוכנית Spark יש מסד נתונים אחד לכל פרויקט. זה כל מה שצריך.

## שלב 3 — חוקי האבטחה

1. בעמוד מסד הנתונים, לשונית **Rules**.
2. מחקו את כל מה שכתוב שם, והדביקו במקומו את התוכן של
   [`firebase/database.rules.json`](../firebase/database.rules.json) — **כמו שהוא, בלי לשנות תו**.
3. **Publish**.

> **גרסה 1.3.0 — חוקים חדשים.** נוסף נתיב `sig` לשידור ההצצה החיה. אם הדבקתם את החוקים לפני כן, הדביקו שוב את הקובץ כמו שהוא ולחצו **Publish**. בלי זה ההצצה החיה לא תתחבר, כי מסד הנתונים ידחה את ההצעה לחיבור; ההצצה עצמה והעלאתה לדרייב לא תלויות בחוקים.

מה החוקים עושים:

- **שום דבר לא נגיש מחוץ ל"תיבה" של משפחה.** אי אפשר לקרוא את מסד הנתונים כולו, ואי אפשר
  לקבל רשימה של משפחות.
- **תיבה של משפחה היא כתובת אקראית באורך 64 תווים**, שנגזרת מהמפתח של המשפחה. מי שלא מכיר
  אותה לא יכול למצוא אותה.
- **בתוך תיבה מותר לכתוב רק "מעטפות" מוצפנות קטנות** במבנה קבוע. כל דבר אחר נדחה.
- **גם השמות נאכפים.** רשומה של מכשיר חייבת להיקרא כמו מזהה של מכשיר, ופקודה כמו מזהה של
  פקודה. כך גם מי שמכיר את הכתובת של תיבה לא יכול למלא אותה ברשומות בשמות שרירותיים.

⚠️ **אל תוסיפו לחוקים דרישת התחברות (`auth`)**, ואל תעברו ל-Test mode. בשליטה מרחוק אין
התחברות ל-Firebase בכלל — ההגנה היא ההצפנה. חוק שדורש התחברות ינעל בחוץ את כל המכשירים.

> גרסה חדשה של האפליקציה עשויה לעדכן את הקובץ. כשזה קורה, הבדיקה העצמית (שלב 7) כותבת
> "חוקי האבטחה לא מעודכנים" — ואז פשוט מדביקים שוב את הקובץ העדכני ולוחצים Publish.

## שלב 4 — כתובת מסד הנתונים

בלשונית **Data**, בראש העמוד, מופיעה כתובת. היא נראית כך:

<div dir="ltr">

```
https://<שם-הפרויקט-שלכם>-default-rtdb.europe-west1.firebasedatabase.app
```

</div>

(במיקום `us-central1` היא מסתיימת ב-`firebaseio.com`.) העתיקו את הכתובת **שמופיעה אצלכם** —
לא את הדוגמה. לוכסן (`/`) בסופה לא מפריע: האפליקציה מתעלמת ממנו.

הכתובת **אינה סוד**: היא לבדה לא פותחת כלום, כי בלי המפתח של המשפחה אין מה לקרוא ואין איך
לכתוב משהו שמכשיר יתייחס אליו.

## שלב 5 — לחבר את האפליקציה

### 5א — למי שבונה את האפליקציה

הוסיפו שורה לקובץ `www/js/keys.local.js` (הקובץ שכבר מכיל את מפתח ה-YouTube; הוא לא נכנס
ל-git):

<div dir="ltr">

```js
export const REMOTE_DB_URL = 'https://<שם-הפרויקט-שלכם>-default-rtdb.europe-west1.firebasedatabase.app';
```

</div>

ובנו כרגיל (`npm run apk` / `./release.sh`). קובץ בלי השורה הזאת = אפליקציה שהשליטה מרחוק
בה פשוט לא מוגדרת, ולא שולחת שום דבר לשום מקום.

⚠️ **כל מי שמתקין את הגרסה שלכם חולק איתכם את המכסה החינמית של מסד הנתונים הזה** — ראו
"מגבלות התוכנית החינמית" למטה לפני שמפיצים לקהל רחב.

### 5ב — מתוך האפליקציה (מסד נתונים של המשפחה)

במסך ההורים ← לשונית **שליטה מרחוק**:

- אם כתוב שלא הוגדר מסד נתונים — הדביקו את הכתובת בתיבה ולחצו **"שמירת הכתובת"**.
- אם כבר יש מסד נתונים שמגיע עם האפליקציה ואתם רוצים משלכם — **הגדרות מתקדמות** ←
  **"🗄 מסד נתונים משלנו"** ← הדביקו ← שמירה. שדה ריק מחזיר למסד הנתונים שמגיע עם האפליקציה.

הכתובת נשמרת בהגדרות המסונכרנות של המשפחה, כך ששאר המכשירים עוברים אליה לבד אחרי הגיבוי
הבא (צריך גיבוי פעיל ל-Google Drive — שלב 6). כך גם מחיקה של הכתובת. בלי גיבוי פעיל השינוי
נשאר במכשיר הזה בלבד, והאפליקציה אומרת זאת מיד אחרי השמירה.

## שלב 6 — הפעלה במכשירים

1. **בכל מכשיר**: מסך ההורים ← הגדרות ← **"☁️ גיבוי וסנכרון לגוגל דרייב"** — מחוברים, לאותו
   חשבון Google. כך המכשירים מזהים זה את זה: המפתח של המשפחה עובר בגיבוי הפרטי שלכם בדרייב.
   אין קודים ואין צימוד ידני.
2. **במכשיר אחד** (למשל הטלפון של ההורים): לשונית **שליטה מרחוק** ← **"הפעלת שליטה מרחוק"**.
3. **בשאר המכשירים**: פתחו את האפליקציה (או חזרו בה למסך הבית). הם מצטרפים לבד.
4. **בטלפון של ההורים**: סמנו **"זה מכשיר של הורה — לא לשלוט בו מרחוק"**, ותנו לכל מכשיר שם
   ("השם שהמכשירים האחרים רואים").

מה חשוב לדעת:

- **מכשיר מקבל פקודות רק כשהאפליקציה פתוחה על המסך שלו.** טאבלט שהאפליקציה בו סגורה או ברקע
  יופיע כ"לא מחובר". (פעולה ברקע מתוכננת לשלב הבא.)
- **כל נעילה או הגבלה שהופעלה מרחוק אפשר לשחרר במכשיר עצמו, עם קוד ההורים.**
- הלשונית נמצאת בכל מכשיר, מאחורי קוד ההורים — אפשר לשלוט מכל מכשיר של המשפחה.

## שלב 7 — בדיקה עצמית

**הגדרות מתקדמות** ← **"🔍 בדיקה עצמית"** ← **"🔍 הרצת הבדיקה"**. הבדיקה רצה מול מסד הנתונים
האמיתי ולא משאירה בו דבר. ✅ בכל השורות = הכול תקין.

| שורה | מה נבדק | אם היא לא ✅ |
|---|---|---|
| כתובת מסד הנתונים | שהוגדרה כתובת תקינה | חזרו לשלב 4–5 |
| הצפנה במכשיר | שה-WebView של המכשיר תומך בהצפנה הנדרשת | עדכנו את "Android System WebView" מחנות האפליקציות |
| מפתח המשפחה | שהשליטה מרחוק מופעלת ושהמפתח הגיע למכשיר | שלב 6 |
| שעון השרת | שאפשר לכתוב למסד הנתונים ולקרוא את השעה שלו | אין אינטרנט, כתובת שגויה, או שהחוקים לא הודבקו (שלב 3) |
| כתיבה וקריאה מוצפנות | הודעה מוצפנת נכתבת, נקראת ונפתחת | החוקים לא הודבקו כמו שהם (שלב 3) |
| כתיבה מחוץ לתיבת המשפחה חסומה | שזר **לא** יכול לכתוב במקום אחר במסד הנתונים | ❌ = מסד הנתונים פתוח לכתיבה! הדביקו מחדש את החוקים |
| קריאה של כל מסד הנתונים חסומה | שזר **לא** יכול לקרוא את מסד הנתונים | ❌ = מסד הנתונים פתוח לקריאה! הדביקו מחדש את החוקים |
| מבנה הנתונים נאכף | שרק מעטפות במבנה הנכון מתקבלות | ⚠️ = חוקים לא מעודכנים; הדביקו מחדש |
| שמות הצמתים נאכפים | שרשומה בשם שאינו מזהה תקין נדחית | ⚠️ = חוקים מגרסה קודמת; הדביקו מחדש את הקובץ העדכני (שלב 3) |
| זיוף שעון חסום | שאי אפשר "לשתול" שעה כוזבת | ⚠️ = חוקים לא מעודכנים; הדביקו מחדש |
| ערוץ עדכונים חי | שהמכשיר מחובר בערוץ החי | ⚠️ "מצב גיבוי" = עובד, עם עיכוב של כמה שניות (ראו מגבלות). ➖ במכשיר של הורה — לא רלוונטי |
| אופן הכתיבה | איך המכשיר כותב למסד הנתונים | "(מסלול חלופי)" = הרשת חוסמת חלק מסוגי הבקשות והאפליקציה עקפה זאת. תקין |

⚠️ עם קוד שגיאה (למשל `HTTP 503` או `network`) בשורות של החוקים = הבדיקה עצמה לא הצליחה לרוץ,
בדרך כלל בגלל הרשת. הריצו שוב.

**שתי קבוצות נוספות, שאינן משמיעות צליל:** **התקן** (התראות, מצלמה ומיקרופון, מנהל המכשיר, מיקום, אסימון ההשכמה,
סוללה וגרסת האפליקציה) ו**חיבורים** (חשבון Google Drive, מפתח YouTube וממסר ההשכמה). כל שורה שאינה ✅ כוללת הסבר קצר
על מה לעשות. מפתח YouTube נבדק בבקשה אחת, שעולה יחידת מכסה אחת.

**צליל והשכמה** הם שני כפתורים נפרדים, מתחת לאזהרה, והם היחידים שמשמיעים צליל: **"🔔 צלצול ניסיון"** מנגן את צליל
השיחה כארבע שניות במכשיר הזה, ברמת העוצמה הנוכחית שלו. **"📳 העירה למכשיר עצמו"** שולח השכמה דרך הממסר: יוצאים מהאפליקציה
(כפתור הבית), וההתראה אמורה להופיע תוך שניות. "נשלחה" אומר שהממסר וגוגל קיבלו את הבקשה — ההתראה עצמה היא מה שבודקים. כשהממסר לא מוגדר במכשיר, הבדיקה לא נשלחת והשורה
מסומנת ➖ "לא נבדקה" ולא ❌.

**הדוח:** **"📋 העתקת הדוח"** ו-**"📤 שיתוף הדוח"** מעתיקים או משתפים טקסט בלבד: כותרת, זמן, והשורות לפי קבוצה. הדוח לא
כולל כתובות, סודות, מפתחות או אסימונים. אם שורה אינה ✅, שלחו את הדוח כמו שהוא.

---

## הודעה מוקלטת לילד

בכרטיס של כל מכשיר יש **"🎥 הודעה מוקלטת"**: סרטון קצר או הודעה קולית מכם, שקופצים על המסך
של הילד. אין מה להקים בשבילה — היא עובדת מעל הגיבוי בדרייב שכבר מחובר.

- **"🎥 צילום סרטון"** פותח את אפליקציית המצלמה של הטלפון; **"📂 בחירת קובץ"** בוחר סרטון או
  הקלטת קול שכבר שמורים בטלפון (גם הקלטה שנעשתה באפליקציה אחרת). אחר כך **"שליחת ההקלטה"**.
  עם הסימון **"לנגן מיד"** ההודעה מתחילה לבד; בלעדיו לוחצים בטאבלט על ▶.
- **האפליקציה עצמה לא מצלמת ולא מקליטה**, ואין לה הרשאת מצלמה או מיקרופון — לא בטלפון ולא
  בטאבלט. הצילום נעשה באפליקציית המצלמה של הטלפון שלכם, והאפליקציה מקבלת קובץ מוכן. אי אפשר
  לצלם או להקליט את הילד מרחוק.
- **שני המכשירים צריכים להיות מחוברים לגיבוי בדרייב** (שלב 6, סעיף 1), לאותו חשבון Google:
  ההקלטה עולה לדרייב של המשפחה, והטאבלט מוריד אותה משם. בטאבלט שאינו מחובר לא יקפוץ מסך
  התחברות; בטלפון תופיע התשובה "המכשיר לא מחובר ל-Drive של המשפחה".
- **עד 64MB** — בערך חצי דקה של צילום, או הודעה קולית בכל אורך סביר.
- **ההקלטה נשמרת בדרייב שלכם יממה לפחות**, בשם שמתחיל ב-`kids-player-message-`. בשליחה של
  הקלטה חדשה נמחקות לצמיתות (לא לסל המחזור) ההקלטות שגילן יותר מיממה — כך שההקלטה האחרונה
  נשארת בדרייב עד השליחה הבאה. אפשר למחוק אותה ידנית בכל רגע; המקור נשאר בטלפון.
- **ההקלטה אינה עוברת דרך מסד הנתונים ואינה מוצפנת במפתח המשפחה**: היא קובץ בדרייב הפרטי
  שלכם, ומוגנת כמו הגיבוי — על ידי חשבון ה-Google. דרך מסד הנתונים עובר רק מזהה הקובץ
  בדרייב (והאם לנגן אותו מיד), מוצפן.
- כל עוד כרטיס ההודעה על המסך, הסרטון שמתנגן בטאבלט ממתין; הוא ממשיך כשהכרטיס נסגר.

---

## מגבלות התוכנית החינמית

המגבלות הן **לכל פרויקט Firebase** — כלומר משותפות לכל המשפחות שמשתמשות באותו מסד נתונים.

| מגבלה | כמה | מה צורך אותה |
|---|---|---|
| חיבורים בו־זמנית | 100 | טאבלט שהאפליקציה פתוחה בו = חיבור אחד. טלפון שהלשונית פתוחה בו = חיבור אחד |
| אחסון | 1GB | כמה קילו־בייטים למשפחה |
| הורדה | כ-10GB בחודש (360MB ביום) | עדכוני מצב ופקודות; בעיקר מכשירים שעובדים ב"מצב גיבוי" |

- **כשנגמרים החיבורים** Firebase דוחה חיבורים חדשים. האפליקציה עוברת אז ל**מצב גיבוי** —
  בודקת כל כמה שניות במקום להאזין — כך שהשליטה מרחוק ממשיכה לעבוד, עם עיכוב של עד כ-5
  שניות. בקשות כאלה לא נספרות כחיבור, אבל כן צורכות יותר הורדה.
- **כשחורגים ממכסת ההורדה או האחסון** Firebase **מכבה את מסד הנתונים עד סוף החודש**. השליטה
  מרחוק תפסיק לעבוד עד אז לכל מי שמשתמש במסד הנתונים הזה. שום דבר אחר באפליקציה לא נפגע,
  ונעילות שכבר הופעלו נשארות עד שמשחררים אותן במכשיר, עם קוד ההורים.

למשפחה אחת, או לכמה עשרות משפחות, המכסה רחוקה מאוד. **מי שמפיץ לקהל רחב** צריך לעקוב אחרי
לשונית **Usage** במסוף Firebase; ומשפחה שלא רוצה להיות תלויה במכסה משותפת מקימה מסד נתונים
משלה (5ב) — חמש דקות, חינם.

---

## שאלות ותקלות

**במכשיר השני עדיין כתוב "השליטה מרחוק כבויה".**
ודאו שבשני המכשירים הגיבוי לדרייב מחובר לאותו חשבון Google, ואז פתחו את האפליקציה מחדש
במכשיר השני. המפתח מגיע עם הגיבוי.

**מכשיר מופיע כ"לא מחובר".**
האפליקציה לא פתוחה על המסך שלו, או שאין לו אינטרנט. הכרטיס מראה מתי נראה לאחרונה.

**"לא נשלח" / "אין תשובה".**
"לא נשלח" — לטלפון שלכם אין חיבור. "אין תשובה" — הפקודה נשלחה והמכשיר לא ענה בזמן (בדרך כלל
כי האפליקציה נסגרה בו בינתיים). פקודה שלא בוצעה בזמן **לא** תתבצע מאוחר יותר.

**בראש הלשונית כתוב "ממתין לשעון השרת…".**
המכשיר לא שופט ולא עונה על שום פקודה לפני שמדד את השעון של מסד הנתונים — כך שעון שגוי במכשיר
לא יכול להחיות פקודה ישנה. בדרך כלל זה נמשך שנייה או שתיים אחרי שהרשת עולה. אם זה נשאר:
אין אינטרנט, או שהחוקים לא הודבקו כמו שהם (שלב 3; הריצו את הבדיקה העצמית).

**"נשלח, אבל המכשיר לא אישר — שלחו שוב".**
נעילה או הגבלה נשלחה למכשיר מחובר, והמכשיר לא אישר אותה בתוך רבע דקה. לחצו שוב. (אם זה חוזר
שוב ושוב בלי סיבה נראית לעין — אפסו את הצימוד; ראו "תיבת הדואר הוצפה" למטה.)

**"המכשיר לא ענה בזמן — ייתכן שהפעולה בוצעה".**
המכשיר קיבל את הפקודה והתחיל לבצע אותה, אבל לא סיים בתוך עשר שניות (מכשיר איטי או עמוס).
ייתכן שהיא בוצעה — מבט בכרטיס המכשיר יראה.

**"תיבת הדואר של המשפחה הוצפה — אפסו את הצימוד".**
מישהו שמכיר את הכתובת של התיבה שלכם מילא אותה ברשומות סרק. הוא **לא** יכול לקרוא דבר ולא
להפעיל דבר במכשירים — הכול מוצפן — אבל הוא יכול להפריע. **"🔁 איפוס הצימוד"** מעביר את
המשפחה לכתובת חדשה שהוא לא מכיר. אם זה קורה במסד נתונים משותף, שקלו להקים מסד נתונים משלכם
(5ב).

**שלחנו הודעה מוקלטת וקיבלנו "ההקלטה לא נמצאה ב-Drive של המשפחה".**
הטאבלט מחובר לחשבון Google אחר מזה של הטלפון, או שההקלטה נמחקה מהדרייב בינתיים. ודאו שבשני
המכשירים הגיבוי מחובר לאותו חשבון.

**"המכשיר לא מצליח לנגן את ההקלטה", או שסרטון הגיע כהודעה קולית בלבד.**
הטאבלט לא יודע לפענח את הקובץ. מצלמות טלפון רבות מצלמות בפורמט "יעילות גבוהה" (HEVC), שטאבלט
ישן מנגן רק את הקול שלו — או בכלל לא. אם בהגדרות המצלמה יש אפשרות לפורמט "תואם יותר"
(H.264), בחרו בה וצלמו שוב.

**"אין מקום פנוי ב-Drive של המשפחה".**
האחסון בחשבון ה-Google מלא. פנו בו מקום ושלחו שוב. (ההקלטות עצמן לא מצטברות: בנות יותר
מיממה נמחקות בשליחה הבאה.)

**לחצנו "צילום סרטון", צילמנו, וחזרנו לאפליקציה בלי הסרטון.**
כנראה אנדרואיד סגר את האפליקציה בזמן שהמצלמה הייתה פתוחה (קורה בטלפון שהזיכרון הפנוי בו
מועט). הסרטון נשמר בדרך כלל בגלריה — בחרו אותו משם עם "📂 בחירת קובץ".

**מכרנו / איבדנו מכשיר.**
**הגדרות מתקדמות** ← **"🔁 איפוס הצימוד"**. נוצר מפתח חדש; המכשירים שעדיין בחשבון Google של
המשפחה מתחברים מחדש לבד, והמכשיר הישן נשאר בחוץ. כדאי גם להוציא אותו מחשבון ה-Google.

**קיבלנו מ-Firebase הודעה שהחוקים מאפשרים גישה בלי התחברות.**
זה נכון, וזה מכוון: כאן ההגנה היא ההצפנה, לא התחברות. **אל "תתקנו" את זה בדרישת התחברות** —
זה ינעל את כל המכשירים בחוץ. מה שכן חשוב: שבבדיקה העצמית (שלב 7) שתי השורות "…חסומה" יהיו ✅.

**רוצים למחוק את כל מה שנשמר במסד הנתונים.**
במסוף Firebase ← Realtime Database ← Data ← מחקו את הענף `f`. המכשירים יירשמו מחדש לבד בפעם
הבאה שהאפליקציה תיפתח בהם. (איפוס הצימוד מוחק בעצמו את התיבה של המשפחה שלכם; בכיבוי, כל
מכשיר מוחק את הרשומות של עצמו כשהוא מתעדכן.)

**מה מי שמחזיק במסד הנתונים רואה על המשפחות?**
כתובות אקראיות, מתי נכתב משהו וכמה הוא גדול — וגם הגודל מעוגל: כל הפקודות, האישורים וההגבלות
הרגילים נראים באותו גודל בדיוק, כך שאי אפשר לנחש לפיו על איזה כפתור לחצתם. לא שמות, לא מה
מתנגן, לא פקודות — כל אלה מוצפנים, והמפתח לא מגיע למסד הנתונים אף פעם.

**חשוב באמת:** המפתח של המשפחה שמור בגיבוי שבחשבון ה-Google שלכם. מי ששולט בחשבון — שולט
במכשירים. **הפעילו אימות דו־שלבי בחשבון Google.**

## השכמה של טאבלט שהאפליקציה בו סגורה (רשות)

עד כאן, פקודה מגיעה לטאבלט רק כשהאפליקציה פתוחה עליו. **השכמה** מוסיפה צעד אחד: כששולחים פקודה
לטאבלט שמופיע כלא מחובר, הטלפון מבקש קודם מ"ממסר" קטן של המשפחה לשלוח לטאבלט הודעת השכמה דרך
Google (Firebase Cloud Messaging), ואחר כך שולח את הפקודה כרגיל. ההשכמה **לא מכילה שום פקודה ולא
קוראת שום דבר** — היא רק מעירה את האפליקציה, וזו פותחת את תיבת הדואר של המשפחה ושופטת את מה שמצאה
בדיוק כמו תמיד. הממסר הוא Google Apps Script שרץ בחשבון ה-Google של המשפחה, בחינם ובלי כרטיס אשראי,
והוא לא רואה אף פעם את המפתח של המשפחה.

זה חלק רשות: בלעדיו הכול עובד כמו קודם. ההגדרה נעשית פעם אחת, במחשב.

**1. לרשום את אפליקציית האנדרואיד בפרויקט ה-Firebase של המשפחה.**
באותו פרויקט משלב 1: ⚙️ **Project settings** ← **General** ← **Add app** ← אנדרואיד. שם החבילה:
`com.assaf.kidsplayer`. מי שמתקין גם את גרסת הפיתוח רושם אפליקציה שנייה עם
`com.assaf.kidsplayer.dev`.

**2. להוריד את `google-services.json` לתיקייה `android/app/`** — רק למי שבונה את האפליקציה בעצמו.
הקובץ מופיע ב-`.gitignore`: **אסור להעלות אותו ל-git**. בלעדיו האפליקציה נבנית כרגיל, רק בלי השכמה.

**3. ליצור מפתח של חשבון שירות.**
במסוף Google Cloud של אותו פרויקט: **IAM & Admin** ← **Service Accounts** ← חשבון חדש עם התפקיד
**Firebase Cloud Messaging API Admin** ← **Keys** ← **Add key** ← JSON. הקובץ שירד הוא סוד: מי
שמחזיק בו יכול לשלוח הודעות לכל המכשירים של הפרויקט. שומרים אותו רק במקום הבא, ומוחקים את
ההעתק מהמחשב.

**4. להקים את הממסר.**
ב-[script.google.com](https://script.google.com) ← **New project** ← מדביקים את כל התוכן של
[`tools/apps-script/wake-relay.gs`](../tools/apps-script/wake-relay.gs). ב-⚙️ **Project Settings** ←
**Script Properties** מוסיפים:

| שם | ערך |
|---|---|
| `WAKE_SECRET` | 32 תווים: ספרות ואותיות `a`–`f` קטנות. לא ממציאים אותו: האפליקציה יוצרת אותו בכפתור "🎲 סוד חדש" בלשונית "שליטה מרחוק", מעתיקים אותו לכאן, ורק אז שומרים באפליקציה בצעד 5 |
| `SA_JSON` | כל הטקסט של קובץ ה-JSON מצעד 3 |
| `FCM_PROJECT_ID` | רשות — בלעדיו נלקח מזהה הפרויקט מתוך `SA_JSON` |

ואז **Deploy** ← **New deployment** ← **Web app**, עם **Execute as: Me** ו-**Who has access:
Anyone**. מעתיקים את הכתובת שמתקבלת — היא נראית כך:
`https://script.google.com/macros/s/…/exec`. פתיחה שלה בדפדפן מחזירה `{"ok":true,…}`: הממסר חי.

**5. להדביק בלשונית "שליטה מרחוק"** את כתובת הממסר ואת אותו קוד בן 32 התווים. שניהם נשמרים
בגיבוי של המשפחה ומגיעים לבד לשאר המכשירים, כמו המפתח.

**מה ההשכמה עושה ומה לא:**
- טלפון שולח לכל טאבלט השכמה אחת לכל היותר בדקה, ורק כשהטאבלט לא מחובר. הממסר מגביל בעצמו גם
  הוא (כמה השכמות בעשר דקות לכל מכשיר, וכמה בשעה לכל המשפחה).
- כשההשכמה נכשלת הפקודה נשלחת בכל זאת, ומחכה בתיבה עד שתפוג. הלשונית אומרת במילים מה קרה: הכתובת
  של הטאבלט התיישנה (הוא מפרסם חדשה בפעם הבאה שהאפליקציה נפתחת בו), הקוד לא תואם לממסר, נשלחו
  יותר מדי השכמות, הממסר לא מוגדר, או ש-Google סירבה.
- כתובת הממסר והקוד הם יכולת להעיר את המכשירים של המשפחה — לא לשלוט בהם. גם מי שמחזיק בשניהם לא
  יכול לשלוח פקודה: פקודה בלי המפתח של המשפחה היא רעש.

**מה תלוי במכשיר עצמו (ולא נבדק עדיין על מכשיר אמיתי):**
- באנדרואיד 13 ומעלה, הטאבלט צריך את ההרשאה להתראות.
- **באנדרואיד 14 ומעלה**, כדי שהאפליקציה תיפתח מהרקע צריך לאשר לה בהגדרות המכשיר **"התראות במסך
  מלא"**. בלי האישור הזה ייתכן שההשכמה תגיע אבל האפליקציה לא תעלה למסך.
- גם עם כל האישורים, האפליקציה נפתחת **רק אם מערכת ההפעלה מרשה** באותו רגע: מצב חיסכון בסוללה,
  Doze, או יצרן שסוגר אפליקציות ברקע — כל אלה יכולים לעכב השכמה או לבלוע אותה.

</div>

## v1.3.0 setup: wake, location, device admin

*(English. This section adds to the Hebrew guide above; it does not replace it. Nothing in it has
been run on a device yet: every step is what the code supports, not a verified walkthrough.)*

All of this is optional. Without it the remote control works as before, for a tablet whose app is
open.

### 1. Register the Android app in the family's Firebase project (for the wake)

1. In the same Firebase project as the database: ⚙️ **Project settings** → **General** →
   **Add app** → Android. Package name: `com.assaf.kidsplayer`. If you also build the debug app,
   register a second Android app with `com.assaf.kidsplayer.dev` (debug builds carry the `.dev`
   suffix).
2. Download `google-services.json` and put it in `android/app/`. **It is gitignored and is NOT in
   the repository: whoever builds the APK adds it.** Never commit it.
3. Build. The Google Services Gradle plugin is applied only when that file exists; without it the
   app builds as before, Firebase never starts, the tablet publishes no FCM token, and no phone
   will ever try to wake it.

### 2. The FCM server side: a service account

In the Google Cloud console of the same project: **IAM & Admin** → **Service Accounts** → create
one with the role **Firebase Cloud Messaging API Admin** → **Keys** → **Add key** → JSON. That
file is a secret (whoever holds it can send messages to the project's devices). Its whole text
goes into the relay's Script Property `SA_JSON` (step 3) and nowhere else; delete the downloaded
copy afterwards.

### 3. Deploy the relay as a web app

1. [script.google.com](https://script.google.com) → **New project** → paste the whole of
   [`tools/apps-script/wake-relay.gs`](../tools/apps-script/wake-relay.gs) (V8 runtime). The file
   holds no secret.
2. ⚙️ **Project Settings** → **Script Properties**:

   | Property | Value |
   |---|---|
   | `WAKE_SECRET` | the 32-character secret (lowercase hex) generated in the app — step 4. Do not invent one. |
   | `SA_JSON` | the whole text of the service-account JSON from step 2 |
   | `FCM_PROJECT_ID` | optional; without it the relay uses `project_id` from `SA_JSON` |

3. **Deploy** → **New deployment** → **Web app**, **Execute as: Me**, **Who has access:
   Anyone**. Copy the web app URL; it must look exactly like
   `https://script.google.com/macros/s/<deployment id>/exec` (the app refuses any other shape).
4. Open that URL in a browser: it answers `{"ok":true,"code":"ok","status":200}` when the relay
   is alive. (That answer does not check the properties; a wake sent to a relay without a valid
   `WAKE_SECRET` or `SA_JSON` is answered `unavailable`.)

### 4. The secret and the URL in the app

On a parent's device, in the remote tab ("שליטה מרחוק"), the wake box:

1. Press **🎲 סוד חדש**. The app generates the secret on the device (`crypto.getRandomValues`) and
   shows it once, with the hint to copy it to Apps Script as `WAKE_SECRET` before saving.
2. Copy it into the relay's `WAKE_SECRET` property (step 3.2).
3. Paste the relay's URL into the URL field and press **שמירה**. Both values are synced account
   settings: they travel in the family's Drive backup and reach the other devices like the family
   key. The form never shows a stored secret again; to change it, generate a new one, put it in
   the relay, and save again.

A phone wakes a tablet at most once a minute, and only when the tablet's card says it is offline
and carries a token; the relay also limits itself (4 wakes per device per 10 minutes, 120 per hour
in all). When a wake fails, its command is still sent at once and waits in the mailbox until it
expires. When a wake is accepted, the phone holds the command for up to 60 seconds, reading the
tablet's presence each second, and sends it only once the tablet reports online; if the tablet does
not come up in that minute, the command is not sent and the parent is told so. The phone's clock
matters too: the relay answers `skew` when the phone's clock is more than two minutes away from the
relay's own, and the app then says that the phone's clock is not set correctly. A relay copied from an
older `wake-relay.gs` answers `auth` to such a request, so copy the current file. The tablet reads its
FCM token for at most 3 seconds when the app starts; a token that comes later is not put on the card
until the app is started again, and the tablet cannot be woken before then.

### 5. On the tablet: notifications and full-screen notifications

- **Android 13+**: the wake's notification needs the notification permission. The app asks for it when
  a parent switches remote control on (in the same press) and when background playback is turned on;
  if it was refused, allow notifications for the app in Android's settings. Without the permission a
  call's ring still plays, but Android may not show the call's full-screen notification
  (REMOTE_CONTROL.md §14.5).
- **Android 14+**: to let the wake bring the app to the screen, allow **Full screen notifications**
  for the app: Settings → Apps → Special app access → Full screen notifications. Without it the
  wake arrives as an ordinary heads-up notification that waits for a tap.
- Battery saving, Doze and manufacturers that close apps in the background can delay or drop a
  wake. A force-stopped app receives no FCM messages until it is opened again (Android's rule).

### 6. On the tablet: the device admin (remote screen-off)

On the tablet itself, in its remote tab, the section "המכשיר הזה" → **הפעלת מנהל המכשיר**. It
opens Android's own activation screen; confirm there. The admin holds one policy only, *lock the
screen*. While it is active the app **cannot be uninstalled until the admin is deactivated** (in
Android's settings, under device admin apps). While the screen is pinned (kiosk) the activation screen cannot
open, and the tab says so. "Screen off" from a phone is a one-shot lock: the tablet can be woken and used again as
usual.

### 7. On the tablet: location

1. **The permission.** The read uses Android's location permission (precise or approximate; there
   is no background location). The app asks for it when a parent arms the location switch, on the
   parent's own press (Android's own dialog). If that grant was refused, allow
   **Location** for the app in Android's settings (Settings → Apps → the app → Permissions →
   Location → "Allow only while using the app"). A read without it is refused as "אין הרשאת מיקום
   במכשיר שהתבקש".
2. **The switch.** On the tablet, in its remote tab, "המכשיר הזה" → **איתור מיקום במכשיר הזה**
   (behind the parent code). It is off by default, kept on this tablet only (never synced), and
   stays as set across restarts.
3. A read happens only while the app is on the tablet's screen. A banner says the location is being
   read, then that it was saved. The point is sealed with the family key and stored in the family's
   own Drive; the history in the phone's remote tab lists the points with a map link. Points older
   than 30 days are deleted at the next launch of the app on any device.

### 8. The overt peek: camera and microphone prompts

On the tablet, in its remote tab, arming the peek (behind the parent code) asks Android for the
camera and the microphone. Refusing either leaves the peek off. The approval is kept on the tablet across
restarts of the app, until the parent takes it away in the same tab. On a parent's phone, the first press of the recorded message's camera button
may also ask for the camera permission (CAMERA is declared since v1.3.0).

## Updating the database rules (v1.3.2)

Version 1.3.2 adds the standing request `fx` (the call-effects switch) to `firebase/database.rules.json`. A database
that still runs the 1.3.1 rules refuses that request: the phone's switch is not stored, and the tablet never sees it.
The self-check's row "אפקטים בשיחות מותרים בחוקים" says so, with the line "חוקי האבטחה לא מעודכנים — אפקטים בשיחות לא
יישלחו. הדביקו מחדש את firebase/database.rules.json". To fix it, paste the whole `firebase/database.rules.json` of this
version into the database's Rules tab and publish it, as in step 3 (the security rules), without changing a character.
Nothing else changes: the relay is not affected, and the phone and the tablet both need the 1.3.2 app for the switch.

## Updating an existing relay (v1.3.2)

From version 1.3.2 the phone asks the relay for a call's wake with the kind `c: 'call'`, and the relay signs that
kind. For a call from a parent's phone it also sends the label `p: 'parent'`, signed as `|parent`; the relay accepts
that label only beside `c: 'call'`, and the tablet needs it to ring a call while the tablet is under a lock. A relay
deployed before that answers `auth`, so the phone sends an ordinary wake instead and shows its line
"נשלחה השכמה רגילה, בלי צליל שיחה…" (the phone's own text, in Hebrew). To get the call tune on a closed tablet,
update the relay once:

1. In the Apps Script project of step 3, replace the whole code with the current
   [`tools/apps-script/wake-relay.gs`](../tools/apps-script/wake-relay.gs). Keep the Script Properties
   (`WAKE_SECRET`, `SA_JSON`, and `FCM_PROJECT_ID` if you set it): they are not in the file.
2. **Deploy** → **Manage deployments** → the pencil (**Edit**) on the existing web app → **Version** →
   **New version** → **Deploy**. The URL stays the same, so the app needs no change.
3. Do not choose **New deployment**. It creates a new URL; the app keeps sending to the old one, which still runs
   the old code.
4. Open the URL in a browser. It answers `{"ok":true,"code":"ok","status":200}`, as before.

The tablet needs v1.3.2 as well: a tablet on an older version shows the ordinary notification for a call's wake,
with no tune.
