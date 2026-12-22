const models = {
  lead: {name:'Оркестратор', model:'GPT-6.2 Sol', role:'Координация', effort:'medium', action:'Выбирает задачу, собирает контекст и объединяет результаты. Сам выполняет небольшие правки.'},
  astra: {name:'Astra', model:'GPT-6.3 Astra', role:'Анализ', effort:'high', action:'Проверяет сложные сценарии и взаимосвязи между сервисами.'},
  sol: {name:'Sol', model:'GPT-6.2 Sol', role:'Разработка', effort:'medium', action:'Вносит изменения в код. В одной рабочей папке одновременно пишет только один агент.'},
  luna: {name:'Luna', model:'GPT-6 Luna', role:'Тесты', effort:'high', action:'Готовит примеры для повторяемых проверок и разбирает вывод тестов. Сами тесты выполняет команда проекта.'},
  terra: {name:'Terra', model:'GPT-6.1 Terra', role:'Интерфейс', effort:'medium', action:'Сравнивает макет и результат в браузере, отмечает визуальные расхождения.'}
};
const skills = {
  debug:['Поиск причины ошибки','debugging-and-error-recovery','Воспроизвести проблему и проверить гипотезу на узком примере.'],
  tdd:['Разработка через тесты','test-driven-development','Добавить падающий тест до исправления, затем проверить результат.'],
  ui:['Разработка интерфейса','frontend-ui-engineering','Проверить компоненты, адаптивность и доступность.'],
  browser:['Проверка в браузере','browser-testing-with-devtools','Пройти пользовательский сценарий и проверить консоль.'],
  api:['Проектирование API','api-and-interface-design','Сверить контракты и обратную совместимость.'],
  review:['Ревью кода','code-review-and-quality','Проверить изменение и риски регрессий.'],
  visual:['Сравнение скриншотов','visual-diff','Сравнить эталонный и текущий снимок при двух размерах окна.']
};
const stages={active:'В работе',waiting:'Ждёт решения',paused:'На паузе',done:'Готово'};
const modes={auto:'Авто',eco:'Экономно',deep:'Глубокий анализ'};
const sample=()=>({
  pid:'BS', mode:'auto',
  projects:[
    {pid:'BS',name:'DEMO SHOP',icon:'box',sel:'BS-142',memo:[
      ['Проверка заказа','Проверить создание заказа и возврат платежа на тестовых данных.','AGENTS.md'],
      ['Повторная обработка платежа','Повторное событие с тем же идентификатором платежа не должно повторно менять баланс.','docs/payments.md · пример'],
      ['Проверка оплаты','Использовать локальные фикстуры. Проверять и последовательную, и одновременную доставку событий.','tests/payments · пример']
    ],tasks:[
      {id:'BS-142',title:'Двойное списание',state:'active',people:['astra','sol','luna'],use:['debug','tdd'],mem:[1,2],time:'14:32',
        prompt:'Иногда оплата заказа списывается дважды. Найди причину, исправь и добавь тесты.',
        reply:'Нашёл причину. Если два уведомления приходят одновременно, оба успевают изменить баланс. Добавил проверку по ID платежа.',
        steps:['Воспроизвести двойное списание','Защитить обработчик от повторной оплаты','Проверить одновременные запросы'],step:2,
        files:[['payment.service.ts',18,4,'- await debit(payment)\n+ await db.transaction(async tx => {\n+   if (await claimOnce(tx, payment.id)) {\n+     await debit(payment, tx)\n+   }\n+ })'],['payment.service.test.ts',32,0,'+ await Promise.all([notify(id), notify(id)])\n+ expect(await debitCount(id)).toBe(1)']],
        finish:'Один платёж изменил баланс ровно один раз. Прошли 12 из 12 тестов, включая одновременную отправку двух уведомлений.',tokens:'18 420'},
      {id:'BS-141',title:'Фильтры каталога',state:'waiting',people:['sol','terra'],use:['ui','browser'],mem:[],time:'13:10',
        prompt:'Проверь, как открываются фильтры на телефоне. Кнопка применения уезжает за экран.',
        reply:'Поправил положение кнопки. Для сравнения экранов до и после правки пригодится новый навык. Можно продолжить и с обычной проверкой в браузере.',
        steps:['Проверить отступы на мобильном','Сравнить виды на двух экранах'],step:1,ask:true,
        finish:'На обоих экранах кнопка применения фильтров осталась видимой.',tokens:'6 710'},
      {id:'BS-140',title:'Синхронизация остатков',state:'paused',people:['sol'],use:['api'],mem:[],time:'12:54',
        prompt:'Проверь, почему остатки не обновляются после отмены заказа.',
        reply:'Нашёл задержку в очереди обновлений. Продолжу с проверки повторной отправки события.',
        steps:['Проверить очередь событий','Проверить повторную отправку'],step:1,finish:'Обновление после отмены проверено на локальном примере.',tokens:'4 250'},
      {id:'BS-139',title:'Экспорт заказов в CSV',state:'done',people:['sol'],use:['tdd'],mem:[],time:'11:05',
        prompt:'Исправь кодировку CSV для Excel.',reply:'Обновил экспорт и добавил пример с кириллицей.',
        steps:['Исправить кодировку','Проверить файл с кириллицей'],step:2,finish:'Проверка CSV прошла. Кириллица отображается корректно.',tokens:'2 920'}
    ]},
    {pid:'FM',name:'Farm',icon:'leaf',sel:'FM-23',memo:[['Интерфейс фермы','Сначала проверять портретный режим телефона.','docs/mobile.md · пример']],tasks:[
      {id:'FM-23',title:'Таймер урожая',state:'active',people:['sol','terra'],use:['ui'],mem:[0],time:'13:23',
       prompt:'Сделай время до сбора урожая заметнее.',reply:'Увеличил контраст таймера. Проверю, помещается ли он на маленьком экране.',
       steps:['Обновить таймер','Проверить портретный режим'],step:1,finish:'Таймер читается на экране шириной 320 пикселей.',tokens:'5 340'}
    ]},
    {pid:'AT',name:'Atlas',icon:'layers',sel:'AT-08',memo:[['Документация','Все запросы к API сопровождать примером ответа.','AGENTS.md · пример']],tasks:[
      {id:'AT-08',title:'Документация API',state:'done',people:['luna'],use:['api'],mem:[0],time:'10:23',
       prompt:'Добавь пример ответа для списка городов.',reply:'Добавил пример с двумя городами.',
       steps:['Проверить поля и типы'],step:1,finish:'Пример соответствует текущей схеме ответа.',tokens:'1 280'}
    ]}
  ]
});
const key='herness.mock.v1';
let db;
try{db=JSON.parse(localStorage.getItem(key))}catch{}
if(!db?.projects?.find(p=>p.pid===db.pid))db=sample();
const project=()=>db.projects.find(p=>p.pid===db.pid);
const tasks=()=>project().tasks;
const task=()=>tasks().find(t=>t.id===project().sel);
const pending=()=>tasks().find(t=>t.ask);
let view='chat', mobilePanel='', folded=false, hideRight=false, collapsed=false;
let draft={}, toastTimer;
function stateMark(state){return `<span class="state ${state}" title="${stages[state]}">${icon({active:'loader-circle',paused:'circle-pause',done:'circle-check',waiting:'clock-3'}[state],15)}</span>`}
function label(t){return `<span class="status ${t.state}">${stateMark(t.state)}${stages[t.state]}</span>`}
function people(t){return t.people.length?t.people:['lead']}
function save(){try{localStorage.setItem(key,JSON.stringify(db))}catch{}}
