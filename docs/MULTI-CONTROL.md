# Multi-Control — исключённый desktop-компонент

Multi-Control не входит в MultiManager Server и будет удалён из исходного
кода отдельной задачей. Документ сохранён только в legacy archive:

[desktop Multi-Control](legacy/desktop/docs/MULTI-CONTROL.md).

Наличие старого кода до завершения очистки не делает функцию частью продукта.

## Почему исключён

Multi-Control реализует синхронное ручное управление несколькими
браузерами (master -> slaves), что противоречит модели MultiManager Server:

- Server предоставляет независимые browser sessions через web UI
- Automation выполняется доверенным процессом через CDP
- Синхронная мышь/клавиатура между браузерами не требуется
