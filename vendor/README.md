Встроенные модули для локального процесса плагина

- `ignore.mjs` — `ignore` 5.3.2, исходный файл `index.js`, лицензия MIT в `ignore.LICENSE`. Проверяет исключения .gitignore и .alfagenignore.
- `diff.mjs` — `diff` 9.0.0, исходный файл `libesm/patch/create.js`, лицензия BSD-3-Clause в `diff.LICENSE`. Формирует построчный просмотр изменений.

Модули `ignore` и `diff` собраны из локально установленных пакетов с помощью esbuild 0.25.5 с параметрами `--bundle --platform=node --format=esm --legal-comments=inline`. Пути в комментариях сборщика приведены к именам пакетов. Сетевой загрузки зависимостей при запуске нет.

`jsx-parser.mjs` содержит функцию разбора из `@babel/parser` 7.29.0 для локальной проверки JSX и TypeScript. Сборка `scripts/build.mjs` обновляет этот модуль и статические файлы панели `src/panel.js` и `src/panel.css`. Для обновления настроек DSH сборка также создаёт `dsh-yaml.mjs` из `yaml` 2.9.1 (ISC). Сборка панели включает React, React DOM, Core DS и иконки. Полный состав собранных пакетов и уведомления об их лицензиях находятся в `THIRD_PARTY.txt`. Текст лицензии [Core Components](https://github.com/core-ds/core-components/blob/master/LICENSE.md) сохранён в `core-ds.LICENSE`. Исходники панели находятся в `ui/`. Код из проверяемого проекта не импортируется при статическом анализе.
