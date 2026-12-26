# دليل الاستجابة للحوادث والتراجع والنسخ الاحتياطي

## 1. الاشتباه في تسريب Token أو Secret
1. أوقف الإرسال فورًا بضبط `WHATSAPP_SEND_ENABLED=false` (أو إيقاف النشر).
2. ألغِ الرمز المسرّب من لوحة Meta Business أو Cloudflare، وأنشئ رمزًا جديدًا.
3. حدّث السر في Secret Manager (`wrangler secret put <NAME>`) — لا تضعه في Git.
4. راجع `audit_logs` و`outbound_attempts` للفترة المشبوهة.
5. أعد اختبار `GET /webhooks/whatsapp` وطلب موقّع في `staging` قبل إعادة التفعيل.

## 2. الاشتباه في تكرار صرف كارت
1. أوقف الإرسال الآلي فورًا (`WHATSAPP_SEND_ENABLED=false`).
2. خذ نسخة احتياطية مشفّرة قبل أي تعديل يدوي.
3. استعلم عن `orders` و`cards` و`audit_logs` (`ORDER_RESERVED`, `ORDER_ISSUED`) عبر `idempotency_key` و`order_id`.
4. **ممنوع** إعادة أي كارت إلى `AVAILABLE` تلقائيًا؛ أي تسوية تتم بقرار إداري موثّق من مالك المشروع.

## 3. التعامل مع رسائل `Dead-letter`
1. افتح `/admin/operations` وأدخل `Bearer Secret` محليًا (لا يُحفظ في المتصفح).
2. فعّل مرشّح **Dead-letter فقط** وراجع آخر رمز خطأ في جدول المحاولات:
   - `META_190` / `HTTP_401`: مشكلة Access Token → أصلح السر أولًا قبل إعادة الجدولة.
   - `META_4` / `HTTP_429` / `HTTP_5xx` / `LEASE_EXPIRED`: خطأ مؤقت → استخدم زر **إعادة جدولة** (`POST /api/admin/operations/messages/retry`).
   - الأخطاء المتعلقة بقوالب `template_*`: تأكد من اعتماد القالب في Meta Business ولغة القالب.
3. تُسجّل كل إعادة جدولة كحدث `OUTBOUND_MANUAL_RETRY` في `audit_logs` دون المساس بحالة الكارت.

## 4. إجراء النسخ الاحتياطي والاستعادة المشفّرة
- **إنشاء نسخة احتياطية**:
  ```bash
  BACKUP_PASSPHRASE='<strong-passphrase>' \
  node scripts/backup_restore.mjs backup \
    --db path/to/source.sqlite \
    --out backups/netcards-YYYYMMDD.enc \
    --manifest backups/netcards-YYYYMMDD.manifest.json
  ```
- **الاستعادة في قاعدة معزولة (لا تستبدل الأصل قبل التحقق)**:
  ```bash
  BACKUP_PASSPHRASE='<strong-passphrase>' \
  node scripts/backup_restore.mjs restore \
    --backup backups/netcards-YYYYMMDD.enc \
    --manifest backups/netcards-YYYYMMDD.manifest.json \
    --out backups/restored.sqlite
  ```
- **التحقق الآلي**: `python3 scripts/restore_drill.py`
- لا تُحذف النسخة الاحتياطية القديمة قبل نجاح التحقق من النسخة الجديدة.

## 5. التراجع (Rollback)
- عند فشل أي اختبار سلامة مخزون أو أمني: أوقف التفعيل وعد إلى آخر Tag/Commit ناجح.
- ترحيلات قاعدة البيانات (`0001`–`0004`) إضافية (Additive) ولا تحذف أعمدة أو تغيّر حالات المخزون القائمة.
