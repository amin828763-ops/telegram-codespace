# راه‌اندازی از صفر — Telegram Codespace

این راهنما برای کسی است که می‌خواهد از هیچ، یک «سرور لینوکس ریشه‌ای» بسازد که
از داخل تلگرام کنترل می‌شود. کل مسیر حدود **۱۵ تا ۳۰ دقیقه** طول می‌کشد و به
دانش قبلی درباره‌ی Cloudflare یا Codespaces نیاز ندارد.

> **هشدار امنیتی:** در پایان این راهنما یک شل root دارید که از تلگرام قابل
> اجراست. ربات را خصوصی نگه دارید، رمزها را در گیت نگذارید و `BRIDGE_SECRET`
> را با هیچ‌کس به اشتراک نگذارید.

---

## ۰) چه چیزهایی لازم است؟

| مورد | توضیح |
|---|---|
| حساب GitHub | باید بتوانید Codespace بسازید. |
| ربات تلگرام | از [@BotFather](https://t.me/BotFather) می‌سازید. |
| حساب Cloudflare | پلن رایگان Workers + D1 کافی است. |
| توکن Cloudflare | با دسترسی‌های مشخص، در بخش ۴ ساخته می‌شود. |
| PAT گیت‌هاب (توصیه‌شده) | برای مدیریت Codespaceها و ذخیره‌ی خودکار secretها. |

نکته‌ی هزینه: هر Codespace دو-هسته‌ای به ازای هر ساعت واقعی، **۲ core-hour**
مصرف می‌کند. پلن رایگان GitHub در ماه **۱۲۰ core-hour** می‌دهد؛ یعنی حدود
۶۰ ساعت روشن بودن. Codespace را بیهوده روشن نگه ندارید.

---

## ۱) ساختن مخزن

1. وارد مخزن پروژه شوید:
   `https://github.com/amin828763-ops/telegram-codespace`
2. روی **Use this template → Create a new repository** بزنید (یا Fork کنید).
3. نام دلخواه بگذارید و **Private** انتخاب کنید.

> چرا Private؟ چون این پروژه به حساب Cloudflare و ربات شخصی شما وصل می‌شود و
> بهتر است نام حساب‌ها و تنظیماتتان عمومی نشود. خودِ کد می‌تواند عمومی بماند،
> اما نسخه‌ی شخصی شما بهتر است خصوصی باشد.

---

## ۲) ساختن Codespace

1. در مخزن خودتان: **Code → Codespaces → Create codespace on main**.
2. نوع ماشین را **2-core، 8 GB RAM، 32 GB storage** انتخاب کنید. کمتر از این،
   devcontainer را خراب می‌کند.
3. منتظر بمانید تا ایمیج ساخته شود (بار اول چند دقیقه طول می‌کشد).

اگر در ترمینال پیام زیر را دیدید، طبیعی است:

```text
Not configured yet. Run: bash scripts/install.sh
```

یعنی هنوز ربات و Worker به هم وصل نشده‌اند. حد مجاز هم‌زمان معمولاً **۲
Codespace** است؛ اگر خطا داد، یکی از Codespaceهای قدیمی را Stop کنید.

---

## ۳) ساختن ربات تلگرام

1. در تلگرام به [@BotFather](https://t.me/BotFather) پیام دهید.
2. دستور `/newbot` را بزنید.
3. یک نام نمایشی و یک username که به `bot` ختم می‌شود انتخاب کنید.
4. توکنی شبیه `123456789:AA...` می‌گیرید. **این توکن را جایی عمومی نگذارید.**
5. فعلاً webhook تنظیم نکنید؛ نصب‌کننده خودش این کار را می‌کند.

اگر قبلاً روی این ربات webhook تنظیم کرده‌اید، یا ربات جدید بسازید، یا موقع نصب
`TELEGRAM_CHAT_ID` را از قبل بدهید (بخش ۶).

---

## ۴) ساختن توکن Cloudflare

1. وارد داشبورد Cloudflare شوید.
2. **My Profile → API Tokens → Create Token → Create Custom Token**.
3. این دسترسی‌ها را بدهید:

| نوع | مورد | سطح |
|---|---|---|
| Account | Workers Scripts | Edit |
| Account | D1 | Edit |
| Account | Account Settings | Read |

4. Account Resources را روی حساب خودتان بگذارید.
5. توکن را یک بار نمایش می‌دهد؛ کپی کنید و در جای امن نگه دارید.

همچنین مطمئن شوید **workers.dev** فعال است: در داشبورد به **Workers & Pages**
بروید و اگر زیردامنه ندارید، یکی بسازید. نصب‌کننده آدرس Worker را از همین
زیردامنه می‌سازد. اگر چند حساب Cloudflare دارید، `CF_ACCOUNT_ID` را هم آماده
داشته باشید (از URL داشبورد یا صفحه‌ی حساب).

---

## ۵) ساختن PAT گیت‌هاب (اختیاری ولی توصیه‌شده)

1. GitHub → **Settings → Developer settings → Personal access tokens →
   Tokens (classic) → Generate new token (classic)**.
2. دسترسی‌های `repo` و `codespace` را بدهید.
3. توکن را کپی کنید.

این توکن به Worker اجازه می‌دهد Codespaceها را روشن/خاموش کند و به نصب‌کننده
اجازه می‌دهد `BRIDGE_SECRET` و `WORKER_URL` را به‌صورت Codespaces secret ذخیره
کند. این توکن با توکن Cloudflare فرق دارد.

---

## ۶) اجرای نصب یک‌دستوری

در ترمینال Codespace:

```bash
bash scripts/install.sh
```

نصب‌کننده به ترتیب این‌ها را می‌پرسد و انجام می‌دهد:

1. **توکن Cloudflare** را می‌گیرد و حساب و زیردامنه‌ی workers.dev را پیدا می‌کند.
2. **توکن ربات** را با `getMe` بررسی می‌کند.
3. لینک `https://t.me/<bot>` را چاپ می‌کند؛ باز کنید و **یک پیام بفرستید**
   تا chat id شما کشف شود (حداکثر ۶۰ ثانیه صبر می‌کند).
4. مخزن را از `git remote` تشخیص می‌دهد (`owner/repo`) و نام Codespace را
   می‌گیرد.
5. در صورت تمایل PAT گیت‌هاب را می‌گیرد.
6. دیتابیس D1 را پیدا/می‌سازد، `deploy/schema.sql` را اعمال می‌کند، Worker را
   دیپلوی می‌کند، webhook را با secret تنظیم می‌کند.
7. فایل‌های `.bridge_secret`، `.worker_url` و `.env` را می‌نویسد
   (`.bridge_secret` و `.env` با دسترسی 0600).
8. در صورت وجود PAT، secretهای Codespaces را ذخیره می‌کند.
9. daemon را بالا می‌آورد و `/bootstrap` را تست می‌کند.

اگر ربات قبلاً webhook داشت و خطای «a webhook is already set» دیدید، یا ربات
جدید بسازید، یا:

```bash
TELEGRAM_CHAT_ID=123456789 bash scripts/install.sh
```

برای ربات تست می‌توانید webhook قبلی را موقتاً بردارید:

```bash
DROP_WEBHOOK=1 bash scripts/install.sh
```

نصب دوباره امن است: `.env` خوانده می‌شود و فقط مقادیر خالی پرسیده می‌شوند.

---

## ۷) اولین تست

1. لینک ربات را باز کنید و `/start` بفرستید.
2. یک پیام ساده بفرستید:

```text
whoami
```

باید `root` برگردد. چند تست دیگر:

```text
uname -a
docker ps
tg-send /etc/hostname
```

در ترمینال Codespace هم می‌توانید سلامت سیستم را ببینید:

```bash
cat .worker_url
curl -sS -H "Authorization: Bearer $(cat .bridge_secret)" "$(cat .worker_url)/bootstrap"
tail -20 /tmp/bridge/guardian.out
```

پاسخ `/bootstrap` باید JSON معتبر و کد HTTP آن `200` باشد. اگر daemon بالا
نیامده باشد، بخش ۱۲ را ببینید.

> **مهم:** `.env`، `.bridge_secret` و `.worker_url` داخل `.gitignore` هستند.
> هرگز آن‌ها را commit یا در چت عمومی ارسال نکنید.

---

## ۸) مسیر نصب دستی (فقط در صورت نیاز)

اگر نمی‌خواهید نصب‌کننده را اجرا کنید، یا می‌خواهید مقادیر را جداگانه بسازید،
نسخه‌ی انگلیسی و کامل در
[docs/SETUP.md](SETUP.md) هست: ساخت D1، اجرای
`scripts/deploy-worker.sh`، تنظیم webhook، نوشتن فایل‌های state و اجرای
`start-daemon.sh`. نصب‌کننده دقیقاً همین کارها را خودکار انجام می‌دهد.

---

## ۹) Codespaceهای بعدی: راه‌اندازی بدون دخالت

اگر در نصب PAT داده باشید، نصب‌کننده دو secret را ذخیره می‌کند:

- `BRIDGE_SECRET`
- `WORKER_URL`

مسیر: **repo → Settings → Codespaces → Secrets**. با وجود این‌ها، هر Codespace
جدیدی در زمان boot خودش daemon را با secretهای درست بالا می‌آورد و نیازی به
اجرای دوباره‌ی نصب نیست.

اگر PAT نداده‌اید، از همان صفحه دستی اضافه کنید؛ مقدارها را از `.bridge_secret`
و `.worker_url` بردارید. یا در Codespace جدید فقط نصب‌کننده را دوباره اجرا کنید.

---

## ۱۰) به‌روزرسانی

در Codespace:

```bash
git pull --ff-only
```

Worker را دوباره دیپلوی کنید (`.env` همه‌ی مقادیر لازم را دارد):

```bash
set -a; . ./.env; set +a
bash scripts/deploy-worker.sh
```

اسکیمای D1 را دوباره اعمال کنید (idempotent است):

```bash
set -a; . ./.env; set +a
python3 scripts/d1_apply.py deploy/schema.sql
```

برای restart کردن daemon:

```bash
sudo bash .devcontainer/start-daemon.sh
```

یا Codespace را Stop/Start کنید تا `postStartCommand` دوباره اجرا شود.

---

## ۱۱) امنیت و نگهداری

- این سیستم یک **شل root** است؛ ربات را فقط برای خودتان نگه دارید و chat id را
  روی حساب خودتان pin کنید (`ADMIN_CHAT_ID` / `ALLOWED_CHAT_ID`).
- توکن Cloudflare را با حداقل دسترسی بسازید؛ از دادن دسترسی همه‌ی حساب‌ها
  خودداری کنید.
- توکن Cloudflare دیپلوی را در `.env` نگه دارید و آن را به‌عنوان
  `CF_API_TOKEN_FOR_WORKER` به Worker ندهید مگر اینکه واقعاً به قابلیت
  account-switcher نیاز داشته باشید.
- `.env` و `.bridge_secret` باید 0600 بمانند (`.worker_url` عمومی است).
- برای چرخش `BRIDGE_SECRET`:

  1. Worker را یک بار با `BRIDGE_SECRET_PREV=<مقدار قدیمی>` دیپلوی کنید.
  2. `BRIDGE_SECRET` جدید بسازید و دوباره دیپلوی کنید.
  3. `.bridge_secret` روی node را به‌روز کنید و daemon را restart کنید.
  4. بعد از به‌روزرسانی همه‌ی nodeها، `BRIDGE_SECRET_PREV` را حذف کنید.

- Codespaceها را بی‌دلیل روشن نگه ندارید؛ سهمیه‌ی core-hour محدود است. برای
  خاموش کردن امن از `/stop` یا صفحه‌ی Codespaces استفاده کنید.

---

## ۱۲) رفع اشکال سریع

| نشانه | علت احتمالی | راه‌حل |
|---|---|---|
| `Not configured yet. Run: bash scripts/install.sh` | اولین boot است و هنوز secret ندارید. | طبیعی است؛ نصب‌کننده را اجرا کنید. |
| Cloudflare: `Authentication error` یا 403 | توکن ناقص است یا حساب اشتباه. | توکن را با سه دسترسی بخش ۴ بسازید؛ `CF_ACCOUNT_ID` را ست کنید. |
| `no workers.dev subdomain` | زیردامنه فعال نیست. | Workers & Pages → ساختن subdomain؛ یا `WORKER_URL` را دستی بدهید. |
| Telegram: `Unauthorized` | توکن ربات غلط است. | از BotFather دوباره کپی کنید؛ کاراکتر اضافه/فاصله نداشته باشد. |
| `a webhook is already set` | ربات قبلاً استفاده شده. | ربات جدید بسازید، یا `TELEGRAM_CHAT_ID` بدهید، یا برای ربات تست `DROP_WEBHOOK=1`. |
| `no message received` | به ربات پیام نداده‌اید. | لینک `t.me/<bot>` را باز کنید و یک پیام بفرستید؛ یا `TELEGRAM_CHAT_ID` را ست کنید. |
| `deploy-worker: upload failed` | توکن Workers Scripts:Edit ندارد. | scope را اصلاح کنید و دوباره اجرا کنید. |
| `/bootstrap` کد 200 نمی‌دهد | daemon بالا نیست یا state ناقص است. | `sudo bash .devcontainer/start-daemon.sh` و `tail -100 /tmp/bridge/guardian.out`. |
| ربات ساکت است | webhook/daemon/WORKER_URL مشکل دارد. | `getWebhookInfo` را چک کنید؛ `.worker_url` و لاگ daemon را ببینید. |
| Codespace ساخته نمی‌شود / ظرفیت | محدودیت ۲ Codespace هم‌زمان. | یکی را Stop کنید؛ نوع ماشین 2-core/8GB/32GB را انتخاب کنید. |
| سهمیه تمام شده | core-hour مصرف شده. | nodeهای اضافی را Stop کنید؛ فقط یکی را نگه دارید. |

برای جزئیات بیشتر: [docs/TROUBLESHOOTING.md](TROUBLESHOOTING.md).

---

## ۱۳) حذف و پاک‌سازی

اگر دیگر نمی‌خواهید از سیستم استفاده کنید:

1. webhook را حذف کنید:

   ```bash
   curl -sS "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/deleteWebhook"
   ```

2. در Cloudflare، Worker و دیتابیس D1 را حذف کنید.
3. فایل‌های محلی را پاک کنید: `.env`، `.bridge_secret`، `.worker_url`.
4. در GitHub، secretهای Codespaces (`BRIDGE_SECRET`، `WORKER_URL`) را حذف کنید.
5. در صورت نیاز، Codespace و مخزن را حذف کنید.

---

## چک‌لیست نهایی

- [ ] مخزن خصوصی ساخته شد.
- [ ] ربات از BotFather ساخته شد و توکنش امن است.
- [ ] توکن Cloudflare با دسترسی‌های Workers/D1/Account Settings ساخته شد.
- [ ] Codespace با مشخصات 2-core/8GB/32GB ساخته شد.
- [ ] `bash scripts/install.sh` بدون خطا تمام شد.
- [ ] `/start` و یک دستور ساده در تلگرام کار می‌کند.
- [ ] `/bootstrap` کد 200 می‌دهد.
- [ ] `BRIDGE_SECRET` و `WORKER_URL` به‌عنوان Codespaces secret ذخیره شده‌اند.
- [ ] می‌دانم چطور node را Stop/Start کنم و سهمیه چقدر است.

اگر همه‌ی موارد بالا درست است، سیستم آماده است. از این به بعد کافی است به
ربات پیام بدهید؛ هر متن ساده به‌عنوان دستور شل root اجرا می‌شود.
