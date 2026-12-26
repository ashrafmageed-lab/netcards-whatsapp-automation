# مرجع واجهات Backend API (`netcards-whatsapp-automation`)

> **ملاحظة أمنية**: جميع مسارات `/api/admin/*` تتطلب ترويسة `Authorization: Bearer <ADMIN_API_SECRET>` وتفرض التحقق من إعدادات البيئة عبر `runtime_config.js` (Fail-closed عند نقص الأسرار في `staging`/`production`).

## المسارات العامة

| Method | Path | الوصف | الاستجابة |
|---|---|---|---|
| `GET` | `/health` | فحص جاهزية الخدمة | `200 { ok: true, service, phase }` |
| `GET` | `/admin/operations` | واجهة لوحة العمليات (HTML RTL بدون أسرار) | `200 text/html` |
| `GET` | `/webhooks/whatsapp` | تحقق Meta (`hub.mode`, `hub.verify_token`, `hub.challenge`) | `200 challenge` أو `400`/`403` |
| `POST` | `/webhooks/whatsapp` | استقبال أحداث Meta (مفردة أو دفعات) مع التحقق من `X-Hub-Signature-256` ومنع التكرار ومعالجة المحادثة وحالات التسليم | `200` أو `400`/`401`/`500` |

## مسارات الإدارة والمخزون

| Method | Path | الوصف |
|---|---|---|
| `GET` | `/api/admin/categories` | عرض الفئات وعدد الكروت المتاحة والمصروفة |
| `GET` | `/api/admin/inventory` | ملخص المخزون لكل فئة (`available`, `issued_or_delivery`, `trash`) |

## مسارات الطلبات والصرف الذري

| Method | Path | الوصف | رموز الحالة |
|---|---|---|---|
| `POST` | `/api/admin/orders/reserve` | حجز كارت واحد ذريًا + تسجيل `ORDER_RESERVED` مع `idempotency_key` | `201 created` / `200 existing` / `400` / `409 out_of_stock \| idempotency_conflict` |
| `POST` | `/api/admin/orders/confirm` | إصدار الكارت والطلب ذريًا + إدراج `CUSTOMER_TEXT` و`CUSTOMER_IMAGE` (و`ADMIN_NOTIFICATION` عند ضبط `ADMIN_WA_ID`) | `200` / `400` / `404` / `409 invalid_transition` |

### وسائل الدفع المقبولة (`paymentMethodClaim` — إقرار من العميل فقط)
`CASH`, `BANK_TRANSFER`, `VODAFONE_CASH`, `INSTAPAY`, `OTHER`.

## مسارات طابور الإرسال والمراقبة

| Method | Path | الوصف |
|---|---|---|
| `POST` | `/api/admin/outbound/claim` | مطالبة رسالة بـ Lease مدته 5 دقائق مع احترام `dead_lettered_at`, `max_attempts`, و`next_attempt_at` |
| `POST` | `/api/admin/outbound/result` | تسجيل نتيجة المحاولة (`SENT` أو `FAILED`) باستخدام نفس `leaseToken` مع حساب Backoff أو Dead-letter |
| `GET` | `/api/admin/operations/summary` | مؤشرات الطابور (بما فيها `dead_letter_messages` و`Leases`) ومحاولات آخر 24 ساعة وآخر الأخطاء |
| `GET` | `/api/admin/operations/messages` | قائمة الرسائل مع مرشحات `limit`, `status`, `kind`, `deadLetter=true` (لا تعيد `lease_token`) |
| `POST` | `/api/admin/operations/messages/retry` | إعادة جدولة يدوية موثّقة لرسالة `dead-letter` فقط (`OUTBOUND_MANUAL_RETRY`) دون تعديل حالة الكارت أو الطلب |
| `GET` | `/api/admin/operations/attempts` | سجل المحاولات مع مرشحات `limit` و`status` (`CLAIMED`, `SENT`, `FAILED`) |
