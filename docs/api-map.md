# Карта протокола Express / eXpress

Проверено 16 октября 2026. Это справка для разработки; адреса серверов, токены, ключи и переписка сюда не входят. API внутренний: наличие метода в bundle не гарантирует полноту выдачи на конкретной установке.

## Protocol evidence

Protocol behavior was investigated against eXpress Electron 3.60.30 and web 3.70.53.
Minified symbol names and offsets below are research locators for those versions, not stable APIs.
Vendor bundles, captures, deployment URLs and user data are not distributed with this project.
Acquire client artifacts separately through your authorized installation.

## Каталог чатов

| Метод | Официальные функции / смещение | Wire-параметры / ответ | Ограничения |
|---|---|---|---|
| `chat_list` | `hDn` ~15996001; selector `xNe` ~7740648; version `ege` ~7367829 | system; `{since:null|string,request_version:6}`; `{chat_list,generated_at}` | Официальный вызов не содержит limit/offset/order. Сырой массив не отсортирован. `since` берётся из ui.chatListGeneratedAt при наличии кэша. |
| `get_chat_list_base_changes` | `pDn` ~15997016; `ege` | system; `{since,request_version:6}`; `{get_chat_list_base_changes,generated_at}` | Отдельный курсор base. Частичные поля имени, настроек, участия, active/left и времени. |
| `get_chat_list_frequent_changes` | `pDn`; `tge` ~7367829; модель `QTn` ~15945195 | system; `{since,request_version:4}` для global-enabled режима, иначе 2; `{get_chat_list_frequent_changes,generated_at}` | Отдельный курсор frequent. last_event ID/time, sorting ID/time, read/received позиции и связанные события. |

Base и frequent требуют merge с прежней сущностью, а не замены всей записи. `null` может означать очистку поля — не отбрасывать. Храните исходные секретные поля только в зашифрованных originals: объединять с публичной проекцией, где keys заменены маркером, нельзя. Текущий CLI использует `chat_list since`; пара специализированных методов исследована, но не включена в основной путь.

`pDn` соединяет ответы через `vU`, `XU`, `bU`, `wU`, затем `mDn` и `fDn`. В bundle курсоры результата могут быть null при пустом объединении; это поведение UI, а не гарантия сервера. CLI сохраняет только валидный серверный generated_at после атомарного merge. Отмена/невалидный ответ не должны продвигать курсор.

## Сортировка

UI `PU` ~7026773 сортирует **локально**: закреплённые чаты, звонки, черновики и каталоги имеют приоритеты. Обычный comparator `fC` ~5500138: убывание `sortingInsertedAt || insertedAt`; для global fallback `updatedAt`. Проверенный полный chat_list имеет множество нарушений порядка last_event и sorting: нельзя прекращать обход сырого chat_list на первом старом чате.

Ранний paged fallback веток проверяет фактический порядок `last_event_inserted_at ?? inserted_at`; пустая ветка учитывается по созданию. Нарушение порядка/неизвестное время отключает раннюю остановку в прочитанной последовательности. Это наблюдаемое поведение сервера, не формальная гарантия для непрочитанного хвоста. Для проверки есть `--verify-catalogue`.

## Ветки

Builder `y2t` ~15051092, viewport limit `bx` ~5667214, feature `thread_list_pagination`. Все варианты `thread_list` версии **2**:

| Режим | Wire payload |
|---|---|
| Первая страница родителя | `{group_chat_id:PARENT,limit:N,request_version:2}` |
| Следующая страница | `{group_chat_id:PARENT,offset:N,limit:N,request_version:2}` |
| Delta | `{group_chat_id:PARENT,since:SERVER_TIME,request_version:2}` **без offset и limit** |
| Global первая страница | `{group_chat_id:null,limit:100,request_version:2}` |
| Поиск | `{name:QUERY,limit:N,request_version:2,offset?:N}` без group_chat_id |

Ответ `{thread_list,generated_at}`; reducer около ~15057845 объединяет данные и применяет локальную PU-сортировку. `thread_id` идентифицирует поток, `group_chat_id` в исходной записи часто идентифицирует **родителя**. CLI хранит `group_chat_id=thread_id`, `parent_chat_id` и исходный source_group_chat_id отдельно.

Не доказано, что global `group_chat_id:null` возвращает все доступные ветки. Прежние web v3.70.53/global-пробы не включали известные свежие ответы; не используйте global вместо обхода родителей без проверки. Версия 6 с пагинацией работала на установке, но delta версии 6 ранее давала неполный результат; не переносить этот вывод на официальный v2-вызов.

**Живая проверка 16.10.2026 опровергла полноту thread delta v2.** За сутки полный обход 76/77 родителей обнаружил 58 свежих веток (16 со старым корнем и свежими ответами), не представленных в delta. У двух родителей delta вернула по 100 записей при полном списке 12 и 7; у остальных delta часто пустая. Один контрольный запрос завершился REQUEST_TIMEOUT. Это не позволяет объявлять весь контроль завершённым и тем более полагаться на delta. `ArchiveReader.threadChanges` оставлен для исследований; production incremental его **не вызывает**.

Рабочий путь — paged fallback с ранней остановкой. Курсор CLI — серверный generated_at отдельно для каждого родителя, стратегия `incremental_threads_strategy:ID=paged-v2-serial`. Курсор без подтверждённой стратегии после прежнего delta-пути игнорируется для ранней остановки: один полный проход восстанавливает охват, и только после успешной истории атомарно сохраняются новая граница и стратегия. Затем действует запас 5 минут. При bounded/error прежняя граница сохраняется; остальные родители завершаются независимо. Полный контроль дополнительно проверяет все обнаруженные heads на отсутствие в кэше, включая старые.

## История и изменения

- `events_history`: `{direction:'backward',group_chat_id,limit,skip_non_affecting_rc:false,skip_to_sync_id_event:true,last_ignore_messages_at:null,sync_id?:CURSOR}`. Обычный чат — topic `groupchat:ID`, чтение веток в текущем reader — system. Переход к следующей странице по последнему event.sync_id, исходные страницы и курсор фиксируются одной транзакцией. Boundary может повторяться; `has_more_events:false` на непустой странице сам по себе не означает полный обход.
- `event_info`: system `{group_chat_id?:ID,sync_ids:[IDS]}`, ответ `info`. Отсутствие записи не доказывает удаление.
- `events_changes`: `Nvn` ~15648027, WS system `{since}`. REST fallback `_Rt`: `/api/v1/messaging/events/events_changes/?since=...`. Handler `nRt` ~14587544: edit/update/delete/ignore/meta. Полнота обнаружения **новых** сообщений через этот журнал не доказана; новый head находится через каталоги. Старые реакции автоматически полностью не сверяются.
- `get_reactions_info`: groupchat topic, `{event_sync_ids:[IDS]}` → `reactions_info` (event_sync_id, reaction_counters со строкой `emoji:count;…`, user_reactions.emoji — массив собственных эмодзи; форма сверена с моделью официального web bundle 3.70.53). CLI 0.5 `reactions --refresh` запрашивает только указанный ID, `--users` явно включает дополнительные списки. `get_reactions_by_users`: `{event_sync_id,reaction,limit,offset}` → `user_huids`, `has_more_entries`.

## Непрочитанные

WS `get_unread_counters`: изученный вызов `{group_chats:[IDS]}`; в данном bundle есть также вызов `group_chats_meta` (builder `w2t`) — не смешивать версии без проверки. REST — **POST**, а не GET: `/api/v1/messaging/chats/get_unread_counters`.

`plt` ~8410342 сначала делает POST без тела; при MALFORMED_REQUEST использует `hlt` с JSON `{group_chats:[IDS]}`. Модели `llt`/`dlt`: result.unread_counters. The observed REST method is POST; do not infer GET from the endpoint name.

## Исходящие

`net/writer.mjs` восстановлен по официальному web bundle; PoC-шифрование не переиспользовать. `message_new`: topic groupchat, group_chat_id/sync_id, payload, keys и signature. Payload — nonce24 + XChaCha20-Poly1305(JSON, AAD=`chat_id:sync_id`); каждый ключ — nonce24 + crypto_box(message_key, recipient_public, sender_private); подпись Ed25519 **над base64-строкой payload**. Reply: `{sync_id,group_chat_id,reply_type,sender_conn_type,source_name,payload:{type,body,from}}`. `add_reaction`: `{reaction,event_sync_id,event_sender}`. Утверждённый outbox — отдельный путь; исследования чтения не разрешают тестовую отправку.

## Измерения и границы доказательств

Передача 16.10.2026: full chat_list 457 записей / ~1.22MB / 857ms; мгновенная delta 0 / 61B / 32ms. Base full 800ms; frequent full 70ms; мгновенные deltas 21/18ms. Thread v2 первая страница limit3 — 81ms, мгновенная delta 28ms. Эти числа описывают конкретный запуск и сеть, не SLA и не доказательство полноты за длительный период.

После изменения протокола: синтетические проверки merge/null, server cursors, tombstones, interrupted history, concurrency/cancellation; затем живой контроль delta против полного каталога и отдельный замер wall time, session lock, подключения, Store open/index, истории и локального запроса. Реальные отчёты/захваты держать в `.runtime/` вне Git; ссылки на их пути — в локальном handoff, не в публичных фикстурах.

Тёплый `chat_list since` проверен за сутки: 29 записей, 27 свежих бесед из 457 полного списка; пропущенных свежих бесед 0, отличий cached head от full 0. Найдена одна запись с признаком неактивности/выхода. Это проверка данной установки и диапазона, не общее обещание API.

## Изоляция thread_list (16.10.2026)

При параллельных запросах разных родителей на одном соединении наблюдались foreign-parent строки и таймауты. Последовательные запросы тех же родителей давали правильный scope. Поэтому ArchiveReader сериализует thread_list на одном socket и проверяет group_chat_id каждой строки; несоответствие — THREAD_PARENT_MISMATCH до записи в БД. Параллельность остальных сетевых этапов сохраняется. На серверную изоляцию ответов без такой проверки не полагаться.
