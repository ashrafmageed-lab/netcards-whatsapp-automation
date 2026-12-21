# NetCards WhatsApp Backend

هذا Backend متوافق مع Cloudflare Workers وCloudflare D1. المرحلة الحالية تدير أحداث WhatsApp والعملاء والجلسات، وتنشئ الطلبات وتحجز الكروت ذريًا، وتؤكد الإصدار الداخلي، وتجهز طابورًا آمنًا لرسائل النص والصورة، وتوفر مراقبة تشغيلية ولوحة Dashboard محمية. تمت إضافة Client مستقل لـWhatsApp Cloud API الرسمي، لكنه غير مربوط بالعامل ولا يُستدعى تلقائيًا بعد.

## المسارات

يقدم `GET /health` فحص الخدمة، و`GET /webhooks/whatsapp` للتحقق من Meta، و`POST /webhooks/whatsapp` لتسجيل الحدث ومنع التكرار وتحديث العميل والجلسة. كما يقدم `GET /api/admin/categories` و`GET /api/admin/inventory` للقراءة الإدارية، و`POST /api/admin/orders/reserve` للحجز، و`POST /api/admin/orders/confirm` للتأكيد، و`POST /api/admin/outbound/claim` لمطالبة رسالة، و`POST /api/admin/outbound/result` لتسجيل نتيجة المحاولة. جميع مسارات الإدارة تتطلب Bearer Secret.

## المراقبة ولوحة العمليات

تتوفر صفحة `GET /admin/operations` كواجهة HTML عربية RTL لا تتضمن أي Secret أو Token، وتطلب من المشغّل Bearer Secret محليًا في المتصفح ثم تستدعي الواجهات المحمية. توفر `GET /api/admin/operations/summary` مؤشرات الطابور والمحاولات والطلبات وآخر حالات الفشل، بينما توفر `GET /api/admin/operations/messages` قائمة الرسائل مع مرشحي `status` و`kind`، وتوفر `GET /api/admin/operations/attempts` سجل المحاولات مع مرشح `status`. جميع بيانات التشغيل لا تُعرض دون Bearer Secret، ولا تُعاد قيمة `lease_token` في نتائج الرسائل.

## طابور النص والصورة

عند تأكيد طلب وتحويله إلى `ISSUED`، ينشئ النظام بشكل idempotent رسالتين في `outbound_messages`: واحدة `CUSTOMER_TEXT` وأخرى `CUSTOMER_IMAGE`، وكلتاهما بحالة `PENDING`. توجد فهرسة فريدة تمنع إنشاء أكثر من رسالة من النوع نفسه للطلب نفسه.

تقوم المطالبة بتحديث الرسالة شرطيًا وتمنحها `lease_token` لمدة خمس دقائق، وتزيد عداد المحاولات وتسجل صفًا immutable في `outbound_attempts` بحالة `CLAIMED`. لا يستطيع عامل آخر مطالبة الرسالة أثناء صلاحية الـLease، وعند انتهائه دون نتيجة تُعزل الرسالة بدل إعادة مطالبتها. لا يحتوي رد المطالبة على كلمة مرور الكارت أو `password_ciphertext`.

بعد تنفيذ الإرسال خارج هذا Backend، يسجل العامل النتيجة عبر `/api/admin/outbound/result` باستخدام الـLease نفسه. النتيجة `SENT` تتطلب `providerMessageId`، والرفض المؤكد `FAILED` يحفظ رمز الخطأ ورسالة محدودة الطول، ويُحدد حقل `retryable` هل يسمح بإعادة المحاولة أم لا؛ أخطاء المصادقة والتحقق الدائمة لا تدخل في حلقة إعادة المحاولة. توجد نتيجة `UNKNOWN` للاتصال المنقطع أو الاستجابة التي لا تثبت هل قبلت Meta الرسالة أم لا؛ تُخزن داخليًا كـ`FAILED` مع `delivery_uncertain=1` و`retryable=0` ولا يسمح نظام المطالبة بإعادة إرسالها تلقائيًا. كما لا يعيد مطالبة حالات `FAILED` التي تحمل `retryable=0`.

إذا انتهى Lease بينما محاولة الإرسال ما زالت `CLAIMED`، فهذا يعني أن العامل توقف قبل تسجيل النتيجة. لا يمكن إثبات هل توقف قبل طلب Meta أم بعد قبولها؛ لذلك يحول العامل التالي المحاولة إلى `FAILED` ويضع `delivery_uncertain=1` على الرسالة ويوقف المطالبة. هذا قرار محافظ يمنع تكرار بيانات الكارت، حتى لو كان العامل قد توقف قبل الإرسال بالفعل. الـLease القديم أو المحاولة المكتملة لا يسمحان بتحديث النتيجة مرة أخرى.

## حالات التسليم والاعتمادية

يظل فشل الإرسال ظاهرًا في `outbound_messages.status` ولا يعيد الكارت تلقائيًا إلى المخزون. الرسائل ذات `delivery_uncertain=1` تظهر منفصلة في لوحة العمليات وتحتاج مراجعة بشرية قبل أي قرار لاحق؛ لا توجد إعادة إرسال تلقائية أو إجراء تسوية يدوي عبر الواجهة حتى الآن. عملية التأكيد ونتائج الطابور منفصلة عن استدعاء Meta، لذلك لا يوجد استدعاء خارجي داخل معاملة قاعدة البيانات.

يعالج `POST /webhooks/whatsapp` حالات Meta الرسمية `sent` و`delivered` و`read` و`failed` بعد التحقق من التوقيع وتسجيل الحدث. يطابق المعالج الحالة عبر `provider_message_id`، ويطبق انتقالات monotonic تمنع رجوع `READ` إلى حالة أقدم أو رجوع `DELIVERED` إلى `SENT`. التكرار idempotent، والحالة الفاشلة لا تعيد الكارت تلقائيًا إلى المخزون. Webhook لحالة غير معروفة أو رسالة غير موجودة يُسجل بأمان دون إنشاء محادثة.

التحقق من `X-Hub-Signature-256` إلزامي افتراضيًا. لا يُسمح بالطلبات غير الموقعة إلا عند ضبط `ALLOW_UNSIGNED_WEBHOOKS=true` في بيئة تطوير محلية معزولة، ولا يجوز ضبطه في staging أو production. لا توضع أسرار Meta أو كلمات مرور الكروت في Git أو السجلات، ولم يتم تثبيت Wrangler أو ربط Cloudflare أو WhatsApp فعليًا بعد.

## موصل WhatsApp Cloud API الرسمي

يوجد الموصل في `src/whatsapp_cloud_api.js` ويستخدم نقطة Meta الرسمية:

```text
POST https://graph.facebook.com/{WHATSAPP_GRAPH_VERSION}/{WHATSAPP_PHONE_NUMBER_ID}/messages
```

يدعم حاليًا بناء وإرسال رسائل `text` ورسائل `image` باستخدام `id` أو `link` للصورة. يرسل المصادقة عبر `Authorization: Bearer`، ويعيد `providerMessageId` من استجابة Meta. يجب توفير الإعدادات من أسرار البيئة فقط:

- `WHATSAPP_GRAPH_VERSION`، والافتراضي الاختباري الحالي `v25.0` وقابل للتغيير قبل النشر.
- `WHATSAPP_PHONE_NUMBER_ID`.
- `WHATSAPP_ACCESS_TOKEN`.

الموصل يصنف أخطاء الشبكة و`408` وأخطاء `5xx` كنتائج ملتبسة `outcomeUnknown` يجب عزلها وعدم إعادة إرسالها تلقائيًا. أخطاء `409` و`425` و`429` التي تصل كاستجابة رفض صريحة قابلة لإعادة المحاولة، بينما أخطاء المصادقة والتحقق الدائمة مثل `400` و`401` و`403` غير قابلة لإعادة المحاولة. لا يسجل الـAccess Token ولا يعيده ضمن الخطأ. لا يقوم الموصل بنفسه بتغيير حالة الطابور؛ يظل تسجيل `SENT` أو `FAILED` عبر Lease مسؤولية طبقة العامل بعد اكتمال ربطه واختباراته.

توجد طبقة الربط في `src/outbound_dispatcher.js`. لا تعمل إلا عند ضبط `WHATSAPP_SEND_ENABLED=true` صراحة، وتعيد `disabled` ولا تطالب الرسالة عندما تكون القيمة غير مفعلة. عند التفعيل، تطالب الرسالة، تستدعي Client المناسب حسب النوع، ثم تسجل `SENT` أو `FAILED` أو `UNKNOWN` باستخدام نفس الـLease. إذا قبلت Meta الرسالة لكن تعذر حفظ `providerMessageId`، لا يسجل العامل `FAILED` كرفض مؤكد؛ تترك المحاولة حتى انتهاء Lease ثم تُعزل. محتوى الرسالة يُمرر إلى العامل من Composer موثوق ولا يُخزن في `outbound_messages`؛ لذلك لا يجوز تمرير كلمة مرور الكارت إلى الطابور أو السجلات. هذه الطبقة ليست مسار HTTP ولا Trigger تلقائيًا بعد.

## إدارة الأسرار وبيئات التشغيل

توجد قواعد التحقق في `src/runtime_config.js`. يحدد `APP_ENV` البيئة الحالية، والقيم المسموحة هي `development` و`staging` و`production`. إذا لم يُضبط `APP_ENV` فالقيمة الافتراضية هي `development`. الإرسال معطل افتراضيًا ولا يُسمح بتفعيله إلا عبر `WHATSAPP_SEND_ENABLED=true`.

في `development` يمكن استخدام `ALLOW_UNSIGNED_WEBHOOKS=true` محليًا فقط. يمنع التحقق هذه القيمة خارج development. في `staging` و`production` يجب توفير `ADMIN_API_SECRET` و`WHATSAPP_APP_SECRET` و`WHATSAPP_VERIFY_TOKEN`. عند تفعيل الإرسال يجب أيضًا توفير `WHATSAPP_PHONE_NUMBER_ID` و`WHATSAPP_ACCESS_TOKEN`. لا تُعرض قيم الأسرار من `publicRuntimeConfig`؛ تُعرض مؤشرات Boolean فقط عن كون الإعداد موجودًا.

تُحفظ الأسرار في Secret Store الخاص ببيئة التشغيل، مثل Cloudflare Worker Secrets عند النشر، ولا تُحفظ في Git أو APK أو Dashboard أو Query Parameters. لا يوجد ملف `.env` حقيقي ملتزم بالمستودع، ولا توجد أسرار حقيقية في بيئة الاختبار الحالية.

## حماية بيانات الكارت وComposer الرسائل

يوجد Composer بيانات الكارت في `src/card_delivery.js`. لا يقرأ الكارت إلا بعد ربط الرسالة بالطلب والكارت والتحقق من أن الرسالة `PENDING` والطلب والكارت في حالة `ISSUED`. يعتمد فك التشفير على دالة `decryptCardPassword` محقونة من Secret Manager؛ لم يتم افتراض صيغة تشفير جديدة ولم يتم تخزين النص الصريح.

ينتج Composer نص الرسالة في الذاكرة فقط، ولا يعيد `password_ciphertext` أو يسجله. يستدعي `outbound_dispatcher.js` الـComposer بعد امتلاك الـLease، وليس قبل المطالبة. فشل فك التشفير يتحول إلى خطأ ثابت `card_password_decryption_failed` دون تمرير تفاصيل مزود الأسرار. لا تزال آلية Secret Manager الفعلية وComposer صورة الكارت خارج هذه الخطوة.

## نافذة خدمة WhatsApp والقوالب

توجد السياسة في `src/whatsapp_delivery_policy.js`. إذا كان آخر نشاط للعميل منذ أقل من 24 ساعة، تعيد السياسة `mode: service` للسماح برسالة خدمة حرة. عند انتهاء النافذة، تشترط اسم Template معتمدًا ورمز لغة صالحًا، وتعـيد `mode: template`. لا تعتمد السياسة على حالة `SENT` ولا تفتح النافذة من تلقاء نفسها؛ مصدر `lastCustomerActivityAt` يجب أن يكون حدثًا واردًا موثقًا من WhatsApp.

يدعم Client الرسمي `sendTemplate` ويبني Payload من النوع `template` مع `name` و`language` وBody parameters النصية. هذه الإضافة لا تستدعي Meta تلقائيًا ولا تتجاوز موافقة Meta على القالب، ولا يزال ربطها بعامل الإنتاج مؤجلًا.

مرجع Meta الرسمي: [إرسال رسائل الخدمة](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages) و[Message API](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/message-api).

## الاختبارات

شغّل `npm test` لاختبارات التطبيع والأمان والمسارات والمحادثة والحجز والتأكيد والتحقق من مدخلات الطابور ولوحة العمليات وموصل Meta وAdapter العامل وإعدادات البيئات وComposer بيانات الكارت وسياسة نافذة الخدمة والقوالب وحالات التسليم الرسمية. شغّل `npm run test:concurrency` لاختبار تنافس الحجز والتأكيد، و`npm run test:queue` لاختبار مطالبة رسالة واحدة وتسجيل محاولة واحدة ونتيجة `SENT` تحت التزامن، و`npm run test:retry` لاختبار ثلاث حالات فشل، وانتهاء Lease، ورفض النتائج المتأخرة، ثم النجاح في المحاولة الرابعة. شغّل `npm run test:operations` لاختبار عدادات الرسائل وLeases والمحاولات والفشل على SQLite ببيانات مزروعة، ثم `npm run check` لفحص صياغة ملفات JavaScript.
