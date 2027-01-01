<div dir="rtl">

# 🌳 הסרטונים שלי — Kids Player

**נגן וידאו בטוח לילדים, בשליטת ההורים, לטאבלט אנדרואיד.**

אפליקציה לילדים בגיל הרך שמנגנת **אך ורק** סרטונים שההורה בחר — בלי המלצות, בלי גלישה ליוטיוב, בלי הפתעות. נבנתה כאפליקציית web ב‑JavaScript טהור (בלי framework) ועטופה ל‑APK עם **Capacitor**.

</div>

<div dir="rtl">

## ✨ למה זה קיים?

יוטיוב — גם YouTube Kids — מציע לילד תוכן שההורה לא בחר: המלצות, סרטונים קשורים, ופרסומות לתוכן אחר. האפליקציה הזו הופכת את המודל: **ההורה אוצר רשימה, והילד רואה רק אותה.**

## 🛡️ עקרונות בטיחות

| עיקרון | איך |
|---|---|
| אין יציאה ליוטיוב | קוד נייטיב בולע כל ניווט ל‑`youtube.com` / `youtu.be` |
| אין המלצות | נגן `youtube-nocookie.com` עם `rel=0`, יציאה אוטומטית לפני מסך הסיום |
| אין ממשק יוטיוב | `controls=0` + שכבת מגע שחוסמת את הלוגו וה‑end-cards |
| רק לינקים שאושרו | כל לינק עובר מסווג קפדני — YouTube ID אמיתי או קובץ וידאו `https` בלבד |
| מסך הורים נעול | קוד PIN בן 4 ספרות (נשמר כ‑hash) |

## 🧒 מה יש באפליקציה

- **פרופילים** — כל ילד/ה עם רשימה משלו, אווטאר חיה וצבע.
- **גלריה ידידותית** — רשת תמונות גדולות עם דפדוף בחצים, RTL מלא בעברית.
- **נגן מותאם ילדים** — בר התקדמות אדום עם גרירה, לחיצה כפולה לדילוג, מסך מלא אמיתי.
- **שני סוגי תוכן** — סרטוני YouTube וקבצי וידאו ישירים (למשל `.mp4` מגוגל דרייב, עם הורדה ושמירה מקומית כשההזרמה נכשלת).
- **גיבוי וסנכרון** — חיבור אופציונלי לחשבון Google שומר את הספרייה, הפרופילים והקוד בדרייב **הפרטי** שלכם, ומסנכרן אותם בין הטלפון, הטאבלט והטלוויזיה. ולהעברה או הוספה בכמות: קובץ לינקים שאפשר לייצא ולייבא.
- **שליטה מרחוק** — מהטלפון של ההורים, באותה אפליקציה: השהיה והמשך, ניגון סרטון מסוים, נעילת מנוחה, נעילה לאפליקציה או לתיקייה, קביעת עוצמת שמע (חד־פעמית; הילד יכול לשנות אותה בכפתורי הטאבלט), הודעה לילד — כתובה, מוקראת או **מוקלטת** (סרטון או הקלטת קול מהטלפון) — ואיתור הטאבלט. מוצפן מקצה לקצה ובלי קודי צימוד — המכשירים מזהים זה את זה דרך הגיבוי בדרייב, וכל נעילה משתחררת במכשיר עצמו עם קוד ההורים. כבוי כברירת מחדל; הקמה חד־פעמית וחינמית: [docs/REMOTE_SETUP.md](docs/REMOTE_SETUP.md).

## 🗺️ בפיתוח (Roadmap)

שדרוג משמעותי בעבודה — ראו את מסמך התכנון המלא:

- 📁 **תיקיות ערוצים** — הוספת ערוץ יוטיוב שלם בלינק אחד; האפליקציה מחלצת את כל הסרטונים, השם והלוגו (YouTube Data API + RSS).
- 🎁 **סרטונים חדשים עטופים כמתנה** — לחיצה ראשונה פותחת עם קונפטי וצליל.
- ⏳ **תור אישור הורים** — תוכן חדש מערוץ ממתין לאישור (עם טוגל auto‑approve לערוץ).
- ☁️ **סנכרון בין מכשירים** — גיבוי לגוגל דרייב (OAuth בסקופ מינימלי `drive.file`), כולל מחיקות.
- 📲 **שיתוף מיוטיוב** — כפתור Share באפליקציית יוטיוב מוסיף סרטון ישירות.
- 🚀 **ביצועים** — IndexedDB, טעינה מדורגת, מסך טעינה מונפש לילדים.
- 🔄 **עדכון גירסה מתוך האפליקציה** — דרך GitHub Releases.
- 📺 מסך תמיד דולק בזמן ניגון, כפתור יציאה ידידותי, כותרת סרטון, ועוד.

## 👨‍👩‍👧 התחלה מהירה להורה

1. מתקינים, בוחרים שם ותמונה לילד/ה — וזה הכול. אין קובץ להגדיר ואין אשף לעבור.
2. **חיבור חשבון Google הוא אופציונלי** ומשמש לדבר אחד: גיבוי אוטומטי של הספרייה
   והפרופילים, וסנכרון בין הטלפון, הטאבלט והטלוויזיה. אפשר לדלג ולהתחבר אחר כך.
3. מוסיפים תוכן באחת משלוש דרכים:
   - **שיתוף מיוטיוב** — כפתור השיתוף באפליקציית יוטיוב ← "הסרטונים שלי" ← קוד הורים ← אישור.
   - **מסך ההורים** (🔒) ← לשונית **הוספה** — מדביקים לינק לסרטון, לערוץ שלם או לרשימת
     השמעה, או מחפשים ביוטיוב ישר מתוך האפליקציה ומוסיפים מהתוצאות.
   - **קובץ לינקים** — לשונית **מקורות** ← 📤 ייצוא / 📥 ייבוא. הדרך להוסיף הרבה בבת
     אחת, ולהעביר ספרייה שלמה למכשיר אחר.

### קובץ הלינקים

קובץ טקסט פשוט. שורה אחת = לינק אחד, ואפשר להוסיף אחרי פסיק שם להצגה, ולערוץ גם
`auto`/`manual`. שורה שמתחילה ב-`#` היא הערה:

```text
# הסרטונים שלי — רשימת לינקים
# פרופיל: נועם
https://www.youtube.com/@SuperSimpleSongs,שירים פשוטים,auto
https://www.youtube.com/watch?v=VIDEO_ID,שיר הפרפרים
https://www.youtube.com/playlist?list=PLAYLIST_ID,שירי בוקר
https://example.com/videos/song.mp4
```

`manual` (ברירת מחדל) = סרטון חדש בערוץ ממתין לאישורכם; `auto` = מופיע לילד מיד.

**הייצוא** שומר קובץ בתיקייה הפרטית של האפליקציה במכשיר (ומראה לכם את הנתיב) וגם פותח
את חלונית השיתוף, כדי שתוכלו לשלוח אותו לעצמכם. **הייבוא** מקבל קובץ (או טקסט מודבק,
לטלוויזיה שאין בה בורר קבצים), מציג לכם מה יש בו לפני שמשהו נכנס, ויכול לייבא לפרופיל
הפתוח או ליצור פרופיל חדש בשם שכתוב בקובץ. כך מעבירים ספרייה בין מכשירים — גם בין
חשבונות Google שונים. הקובץ לא מועלה לשום מקום מעצמו.

> **מגרסה 1.0.38 אין יותר רשימת מקורות ב-Google Sheets.** התוכן נשמר באפליקציה ומגובה
> בקובץ ה-JSON היחיד שבדרייב. משפחות שהיה להן גיליון עוברות מיגרציה אוטומטית בהפעלה
> הראשונה אחרי השדרוג — הוא נקרא פעם אחרונה, מקופל לתוך האפליקציה, והקובץ נמחק מהדרייב.
> ראו [GOOGLE_CLOUD_SETUP.md](GOOGLE_CLOUD_SETUP.md) להגדרת ה-OAuth והגיבוי.

## 🔧 פיתוח

</div>

```bash
# web preview (UI only — native features work only in the APK)
npm run serve        # → http://localhost:5173 (fixed port)

# tests
npm test             # node:test

# build the APK
npm install
npx cap add android  # first time only — then apply native-reference/MainActivity.java
npm run apk          # cap copy + gradlew assembleDebug
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

<div dir="rtl">

דרישות: Node.js 18+, JDK 17, Android SDK.

> 🛠️ **למתחזקים ולפיתוח עתידי:**
> - [CLAUDE.md](CLAUDE.md) — פקודות, אינווריאנטים קשיחים, וזרימת אימות (נטען אוטומטית לסשן AI).
> - [ARCHITECTURE.md](ARCHITECTURE.md) — מפת מודולים, סכמת ה‑DB, וזרימות הסנכרון/נגן/עדכון.
> - [DEVELOPMENT.md](DEVELOPMENT.md) — הארכיטקטורה המקורית + תוספת המהפך (§14-§18) וה‑gotchas.
> - [INSTALL_AND_RELEASE.md](INSTALL_AND_RELEASE.md) — התקנה בטאבלט ושחרור גרסה, צעד-צעד בעברית.
> - [PUBLISHING.md](PUBLISHING.md) — כללי חתימה, למה לא חנות Play, וצ'קליסט release.
> - [GOOGLE_CLOUD_SETUP.md](GOOGLE_CLOUD_SETUP.md) — הקמת OAuth ומפתח YouTube API (חד-פעמי).

## 📁 מבנה הפרויקט

</div>

```
www/                    the entire app (vanilla JS, ES modules, no bundler)
  index.html            all views in one document (RTL Hebrew)
  css/styles.css
  js/
    app.js              views, gallery, watch, PIN, parent screen
    player.js           YouTube IFrame + <video>, shared custom HUD
    store.js            data model, link classifier (the safety boundary), profiles
    sync.js             legacy list mirroring (CSV; snapshot import only since v1.0.19)
    media.js            stream → download+cache fallback for direct files
    platform.js         Capacitor shim with browser fallbacks
    pin.js              hashed parent PIN
    remote*.js, rtdb.js remote control: pure rules, cipher, transport, engine (docs/REMOTE_CONTROL.md)
    medialogic.js, drivemedia.js  a recorded message from the parent: pure rules + the Drive door
firebase/               database.rules.json — the remote-control mailbox's security rules
tools/fake-rtdb.mjs     in-memory stand-in for that database (tests + the dev server)
test/                   node:test unit tests
native-reference/       canonical native tweaks (MainActivity.java)
dev-server.mjs          local dev server (no-store + CORS proxy + the database stand-in)
capacitor.config.json
```

<div dir="rtl">

## ⚠️ מגבלות ידועות (בכנות)

- **פרסומות יוטיוב** בסרטונים ממונטזים אינן ניתנות לחסימה בשום שיטה תקנית — העדיפו ערוצים דלי-פרסומות.
- **end-cards** של יוטיוב עלולים להבהב לרגע לפני היציאה האוטומטית.
- הזרמת קבצים גדולים מגוגל דרייב לא יציבה — האפליקציה מורידה פעם אחת ושומרת מקומית.
- פורמט אמין: **mp4 (H.264/AAC)**.

## 🔒 נעילת הילד באפליקציה (מומלץ)

הפעילו **App pinning** באנדרואיד (הגדרות ← אבטחה ← הצמדת אפליקציה) והצמידו את האפליקציה — כך ילד קטן לא יכול לצאת ממנה.

## 📄 רישיון ושימוש

פרויקט משפחתי פרטי. מופץ בהתקנה ידנית (sideload) בלבד — לא בחנות. ראו הערות תאימות ל‑YouTube API ToS במסמכי הפרויקט.

</div>
