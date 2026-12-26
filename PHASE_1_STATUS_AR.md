# حالة مراحل Backend من الأولى إلى السادسة

## المرحلة الأولى

تم إنشاء Backend داخل `backend/` باستخدام Cloudflare Worker-compatible JavaScript وD1-compatible SQL. يتضمن المخطط الأساسي 11 جدولًا للفئات والكروت والعملاء والجلسات والطلبات وأحداث WhatsApp والرسائل الصادرة وسجل التدقيق والإعدادات وبيانات المخطط.

تم تنفيذ `GET /health` و`GET /webhooks/whatsapp` و`POST /webhooks/whatsapp` وواجهتي القراءة الإداريتين للفئات والمخزون. التحقق من توقيع Meta إلزامي افتراضيًا، وتكرار `provider_event_id` لا ينشئ معالجة جديدة.

## المرحلة الثانية: العملاء والجلسات وتدفق المحادثة

تمت إضافة الترحيل `0002_conversation_sessions.sql`، بما يضيف فهارس بحث العملاء والجلسات ويرفع `schema_version` إلى `2` دون تغيير حالة المخزون. ينشئ النظام العميل أو يحدثه باستخدام `provider_user_id`، ويحفظ الاسم ورقم WhatsApp وآخر ظهور، ويدير جلسة مدتها 30 دقيقة وحالات بدء واختيار الفئة ووسيلة الدفع والتأكيد والإكمال.

## المرحلة الثالثة: الطلبات والحجز الذري

تمت إضافة `reserveCard` وEndpoint `POST /api/admin/orders/reserve`. يتحقق الطلب من البيانات ومفتاح `idempotency_key`، ثم ينفذ Batch ذريًا يختار كارتًا متاحًا واحدًا ويغير حالته من `AVAILABLE` إلى `RESERVED` وينشئ طلبًا بحالة `CREATED`. إعادة نفس المفتاح تعيد الطلب السابق، ولا تُعاد كلمة مرور الكارت أو تشفيرها.

## المرحلة الرابعة: تأكيد الطلب والإصدار

تمت إضافة `confirmOrder` وEndpoint `POST /api/admin/orders/confirm`. لا يقبل النظام إلا طلبًا بحالة `CREATED` وكارتًا بحالة `RESERVED`. ينفذ Batch ذريًا يحول الكارت إلى `ISSUED` ويسجل `issued_at`، ويحّول الطلب إلى `ISSUED`، ويسجل `ORDER_ISSUED`، ويجعل جلسة العميل `COMPLETED` إذا كانت في حالة `CONFIRM`. إعادة التأكيد idempotent ولا تنشئ انتقالًا ثانيًا.

## المرحلة الخامسة: طابور الإرسال ومحاولات النص والصورة

تمت إضافة الترحيل `0003_outbound_delivery_queue.sql`، الذي يرفع `schema_version` إلى `3`، ويضيف أعمدة Lease إلى `outbound_messages`، وفهرسًا فريدًا يمنع تكرار نوع الرسالة للطلب، وجدول `outbound_attempts` لتسجيل كل محاولة بشكل immutable.

بعد نجاح التأكيد، ينشئ النظام رسالتي `CUSTOMER_TEXT` و`CUSTOMER_IMAGE` بحالة `PENDING` داخل نفس عملية الإصدار وبشكل idempotent. يطالب العامل بالرسالة عبر `POST /api/admin/outbound/claim` باستخدام Lease مدته خمس دقائق، ويزيد عداد المحاولات ويسجل محاولة `CLAIMED`. بعد الإرسال الخارجي، يسجل العامل `SENT` أو `FAILED` عبر `POST /api/admin/outbound/result` باستخدام الـLease نفسه. النتيجة `SENT` تحتاج `providerMessageId`، والـLease المنتهي أو المستخدم سابقًا لا يستطيع تعديل الرسالة.

لم يتم استدعاء Meta أو WhatsApp فعليًا، ولم يتم فك تشفير كلمة مرور الكارت أو وضعها داخل الطابور. فشل الإرسال يظل ظاهرًا ولا يعيد الكارت تلقائيًا إلى المخزون.

## المرحلة السادسة: المراقبة ولوحة تحكم العمليات

تمت إضافة `operations.js` لحساب مؤشرات الطابور والمحاولات والطلبات، واسترجاع الرسائل والمحاولات مع مرشحات آمنة وحد أعلى للنتائج. تشمل المؤشرات إجمالي الرسائل، الحالات `PENDING` و`FAILED` والمكتملة، والـLeases النشطة والمنتهية، ومحاولات آخر 24 ساعة، وآخر حالات الفشل والرسائل. لا تُعاد `lease_token` ضمن بيانات العرض.

تمت إضافة `GET /admin/operations` كصفحة Dashboard عربية RTL لا تخزن الأسرار، وواجهات الإدارة المحمية `GET /api/admin/operations/summary` و`GET /api/admin/operations/messages` و`GET /api/admin/operations/attempts`. الصفحة العامة لا تعرض بيانات تشغيلية؛ يقدّم المشغّل Bearer Secret محليًا لاستدعاء الواجهات المحمية. لم تتم إضافة أي Connector أو تفعيل إرسال WhatsApp فعلي.

## النقطة الأولى من المرحلة التالية: Client WhatsApp Business Cloud API الرسمي

تم إنشاء `backend/src/whatsapp_cloud_api.js` كطبقة مستقلة تستخدم نقطة Meta الرسمية `POST /{Version}/{Phone-Number-ID}/messages`. يدعم Client رسائل النص ورسائل الصور باستخدام Media ID أو رابط صورة، ويعيد `providerMessageId` بعد نجاح استجابة Meta. الإعدادات `WHATSAPP_GRAPH_VERSION` و`WHATSAPP_PHONE_NUMBER_ID` و`WHATSAPP_ACCESS_TOKEN` تُقرأ من بيئة التشغيل فقط، ولا تُحفظ في المستودع.

تمت إضافة تصنيفات آمنة لأخطاء الشبكة و`429` و`5xx` كقابلة لإعادة المحاولة، وأخطاء المصادقة كغير قابلة لإعادة المحاولة، مع عدم تضمين Access Token في الأخطاء. الموصل لا يزال غير مربوط بعامل الطابور ولا يرسل تلقائيًا؛ الربط سيأتي بعد بناء طبقة العامل، حماية بيانات الكارت، وسياسة القوالب والاختبارات النهائية.

تمت إضافة `outbound_dispatcher.js` كطبقة Adapter تجريبية بين المطالبة وClient Meta. لا تطالب الرسالة ولا ترسل شيئًا إلا عند ضبط `WHATSAPP_SEND_ENABLED=true` صراحة. عند التفعيل، تستخدم نفس الـLease لتسجيل `SENT` أو `FAILED`. لا تخزن الطبقة محتوى الرسالة أو كلمة مرور الكارت في قاعدة البيانات؛ المحتوى يجب أن يأتي من Composer موثوق لاحقًا. لا يوجد مسار HTTP أو Trigger تلقائي يستدعيها حتى الآن.

## النقطة الثانية: إدارة الأسرار وتهيئة بيئات التشغيل

تم إنشاء `backend/src/runtime_config.js` للتحقق من `APP_ENV` والتمييز بين `development` و`staging` و`production`. يظل `WHATSAPP_SEND_ENABLED` معطلًا افتراضيًا، ويُمنع `ALLOW_UNSIGNED_WEBHOOKS=true` خارج development. تفرض staging وproduction وجود `ADMIN_API_SECRET` و`WHATSAPP_APP_SECRET` و`WHATSAPP_VERIFY_TOKEN`، وتفرض بيانات Meta الخاصة بالإرسال عند تفعيل العلم فقط.

تمت إضافة `publicRuntimeConfig` لإرجاع حالة مُنقّحة لا تحتوي قيم الأسرار، مع اختبارات تمنع تسريبها. لم تتم إضافة أي Secret حقيقي أو ملف `.env` إلى المستودع، ولم يتم ربط إعدادات deployment أو تفعيل الإرسال.

## النقطة الثالثة: حماية بيانات الكارت وComposer الرسائل

تم إنشاء `backend/src/card_delivery.js` لقراءة بيانات الكارت المرتبط بالرسالة بعد التحقق من حالات الرسالة والطلب والكارت. يعتمد Composer على `decryptCardPassword` محقونة من Secret Manager بدل افتراض صيغة تشفير جديدة. ينتج نص التسليم في الذاكرة فقط ولا يعيد `password_ciphertext` أو يسجله، ويحجب تفاصيل فشل فك التشفير.

تم تعديل `outbound_dispatcher.js` ليشغّل Composer بعد امتلاك الـLease، ثم يمرر المحتوى إلى Client الإرسال، بحيث لا يتم تجهيز بيانات الكارت قبل المطالبة ولا تُخزن في `outbound_messages`. لم يتم بعد تنفيذ Secret Manager الفعلي أو Composer صورة الكارت، ولم يتم تفعيل الإرسال.

## النقطة الرابعة: نافذة خدمة WhatsApp والقوالب المعتمدة

تم إنشاء `backend/src/whatsapp_delivery_policy.js` لتحديد نمط الإرسال اعتمادًا على آخر نشاط وارد موثق للعميل. داخل نافذة 24 ساعة تعيد السياسة `service`، وبعد انتهائها تشترط اسم Template ورمز لغة صالحين وتعيد `template`. أضيف `buildTemplatePayload` و`sendTemplate` إلى Client الرسمي، مع دعم Body parameters النصية.

السياسة لا تعتبر `SENT` نشاطًا واردًا ولا تمدد النافذة تلقائيًا، ولا تتجاوز اعتماد Meta للقوالب. لم يتم ربط القوالب بعامل الإنتاج أو تفعيل الإرسال.

## النقطة الخامسة: Webhook حالات التسليم الرسمية

تمت إضافة `backend/src/delivery_status.js` لتطبيع حالات `sent` و`delivered` و`read` و`failed`، وتحديث `outbound_messages` عبر `provider_message_id` بتعبير SQL شرطي ذري. يمنع التحديث رجوع `READ` أو `DELIVERED` إلى حالة أقدم، ويحد طول تفاصيل فشل مزود الخدمة ولا يسجل أي سر. حالات التكرار، والحالات خارج الترتيب، والرسائل غير الموجودة لا تنشئ محادثة ولا تعيد الكارت إلى المخزون.

تم تعديل `receiveWebhook` لمعالجة حالة التسليم بعد التوقيع وتسجيل الحدث، مع إبقاء الرسائل الواردة فقط في مسار المحادثة. أضيفت اختبارات التطبيع، والفشل المحدود، والرسائل غير المعروفة، وحماية الانتقالات monotonic.

## الاختبارات والتحقق

نجحت 57 اختبارًا في Node، وتشمل Composer بيانات الكارت والتحقق من الحالات وعدم تسريب `password_ciphertext`، وسياسة نافذة 24 ساعة وبناء وإرسال القوالب، وحالات Webhook الرسمية وتحديث الرسائل خارج الترتيب، بالإضافة إلى اختبارات الموصل وAdapter العامل وإدارة الأسرار والأمان وتطبيع Webhook والمسارات والمحادثة والحجز والتأكيد والتحقق من مدخلات الطابور وحماية مسارات Dashboard وغياب الأسرار من صفحة العرض واختبارات Client Meta للنص والصورة وأخطاء الشبكة و429 و401. نجح فحص صياغة JavaScript. نجح اختبار SQLite متعدد الخيوط للحجز والتأكيد، كما نجح اختبار طابور الإرسال الذي تنافست فيه 8 عمال على رسالة واحدة وانتهى بمطالبة واحدة ومحاولة واحدة ونتيجة `SENT`. أضيف اختبار شامل للفشل المتكرر: ثلاث محاولات فاشلة، محاولة عالقة انتهى Lease الخاص بها، رفض نتيجة متأخرة، ثم نجاح في المحاولة الرابعة مع سجل أربع محاولات مرتب. وأضيف اختبار SQLite لمؤشرات لوحة العمليات يغطي حالات `PENDING` و`FAILED` و`SENT` والـLease النشط والمنتهي ومحاولات الفشل والنجاح.

## الحدود الحالية

لم يتم تثبيت Wrangler أو ربط Cloudflare D1 أو تزويد بيئة التشغيل بأي Token أو Secret حقيقي. تم بناء Client موصل Meta الرسمي وComposer يعتمد على فك تشفير محقون وسياسة نافذة الخدمة والقالب ومعالجة Webhook حالات التسليم، لكن لم يتم ربط Secret Manager الفعلي أو تفعيل الإرسال. الطابور والمطالبة وتسجيل النتائج وإعادة المحاولة بعد انتهاء Lease والمراقبة التشغيلية جاهزة كطبقة آمنة، بينما Composer صورة الكارت، وربط القوالب بالعامل، ونسخ الاستعادة لم تُنفذ بعد. لا يوجد تعديل على تطبيق Android القديم.

## معيار الانتقال التالي

قبل تفعيل الإرسال الحقيقي يجب إضافة موصل WhatsApp Cloud API الرسمي خارج معاملات قاعدة البيانات، وإدارة الأسرار، واختبارات فشل الشبكة وإعادة التشغيل وانتهاء الـLease، وحماية تسليم بيانات الكارت، وقواعد القوالب بعد نافذة 24 ساعة، وبيئة staging منفصلة وموافقة مالك المشروع. لا يعني `ISSUED` أو `SENT` وحدهما إثبات وصول الكارت إلى العميل؛ يجب الاعتماد على Webhook حالة التسليم في مرحلة لاحقة.

## تحديث المراحل بعد التدقيق (A / B / C / E1–E3)

- **المرحلة A (`0584a73`)**:
  - ربط `loadRuntimeConfig` و`assertProductionSafeConfig` داخل `backend/src/index.js` مع Fail-closed (`500 configuration_error`) واستخدام `return await` في كل مسارات `fetch()`.
  - إضافة وحدة تشفير `AES-256-GCM` بإصدارات وتدوير مفاتيح (`backend/src/card_cipher.js`).
  - توثيق `ORDER_RESERVED` في `audit_logs` داخل المعاملة الذرية ومعالجة تعارض `UNIQUE` المتزامن على `orders.idempotency_key` في `reserveCard`.
  - فرض التحقق من `lease_token` في SQL والذاكرة داخل `card_delivery.js`.
  - منع الكتابة فوق `last_error` عند وصول `FAILED` متأخر لرسالة حالتها `DELIVERED` أو `READ`.
  - دعم دفعات Webhook الكاملة عبر `normalizeWebhookEvents`.
- **المرحلة B (`4daada5`)**:
  - إضافة الترحيل `0004_outbound_retry_backoff.sql` (يرفع `schema_version` إلى `4`) مع أعمدة `next_attempt_at`, `max_attempts`, `dead_lettered_at`.
  - تطبيق Exponential Backoff ومنع المطالبة اللانهائية وإنهاء الأخطاء غير القابلة لإعادة المحاولة كـ `dead_letter`.
  - ربط سياسة نافذة 24 ساعة والقوالب بـ `outbound_dispatcher.js` وإضافة `uploadMedia` إلى `whatsapp_cloud_api.js`.
  - إضافة مولّد صورة التذكرة الخادمي (`backend/src/ticket_image.js`) مقتبسًا من تصميم `VoucherTicketGenerator.kt` مع تهريب XML والرفع عبر Meta Media API.
  - إدراج `ADMIN_NOTIFICATION` ذريًا عند ضبط `ADMIN_WA_ID` مع Composer خاص في `card_delivery.js`.
- **المرحلة C (`76a722e`)**:
  - ترقية تطبيع العربية (`normalizeText`) لإزالة التشكيل وتوحيد الهمزات والأرقام الهندية، وإصلاح مطابقة `إنستا باي` وإضافة `OTHER`.
  - ربط حالة `CONFIRM` في `processConversation` بالحجز والتأكيد الذريين بمفتاح Idempotency ثابت مشتق من الجلسة.
  - ترقية لوحة العمليات بالفلاتر وجدول المحاولات ومؤشر `Dead-letter` وإعادة الجدولة اليدوية الموثّقة (`POST /api/admin/operations/messages/retry`).
- **المرحلة E1–E3**:
  - إضافة `.gitignore` وتحديث `backend/wrangler.toml.example` وإنشاء خط CI في `.github/workflows/backend-ci.yml`.
  - إضافة أدوات النسخ الاحتياطي والاستعادة المشفّرة (`scripts/backup_restore.mjs`) واختبار الاستعادة الآلي (`scripts/restore_drill.py`).
  - تحديث `README.md` وإضافة `docs/api/BACKEND_API_AR.md` و`docs/adr/0001-architecture-decisions.md` و`docs/runbooks/INCIDENTS_AND_ROLLBACK_AR.md`.
