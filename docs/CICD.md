# CI/CD MultiManager Server

## Статус

Server pipeline ещё не реализован. Документ описывает будущие gates.

## Целевые принципы

- Команды описываются в `package.json` scripts и будущих задачах
- Release/deploy не выполняются автоматически до отдельного решения

## Обязательные будущие gates

- `tests` — unit/integration tests (если настроены)
- `lint` / `typecheck` (если настроены)
- `image/container build` — для deployment-задач
- `secret scan` — проверка утечек секретов
- `dependency audit` — аудит зависимостей
- `linux runtime smoke` — smoke test runtime на Linux

## Что не входит

- Описание CI provider или YAML — выбирается отдельной задачей
- Electron artifacts или desktop update process

## Legacy CI/CD

Старый CI/CD сохранён в [legacy CICD](legacy/desktop/docs/CICD.md).
Он включает desktop release pipeline и не является текущим server contract.
