# benchmark/results

Сюди `benchmark/run.py` складає результати прогонів. Вміст теки (крім цього файлу) у git не
потрапляє: сирі дані великі й прив'язані до конкретної машини.

```
results/
  <YYYYmmdd-HHMMSS>-<scenario>[-<label>]/     сесія: один виклик run.py
    session.json                              аргументи виклику і характеристики машини
    <variant>/                                один прогін Locust (u100, g50, text-4KB, ...)
      params.json                             усі параметри прогону, git-коміт, час, код виходу Locust
      topology.json                           які акаунти в яких чатах (створено сідером)
      locust_stats.csv                        підсумкові перцентилі по кожному ендпоінту і метриці
      locust_stats_history.csv                те саме щосекунди (--csv-full-history)
      locust_failures.csv, locust_exceptions.csv
      locust_report.html                      стандартний HTML-звіт Locust
      samples/samples-<pid>.csv               сирі заміри: доставка, ротація, вкладення, handshake
      docker_stats.csv                        CPU/RAM/мережа кожного контейнера bench-проєкту
      steps.json                              (ramp) кроки навантаження і перевірка SLO
      server_before.json, server_after.json   лічильники Mongo/Postgres/Redis, повільні запити Mongo
      api.log, api_errors.txt                 лог api за час прогону і рядки ERROR/Traceback
    report/
      index.html                              самодостатній звіт (графіки вбудовані, без CDN)
      charts/*.png                            ті самі графіки окремими файлами
      summary.md, summary.json                зведена таблиця
  <YYYYmmdd-HHMMSS>-matrix/<scenario>/<variant>/  те саме для --matrix
  compare-<YYYYmmdd-HHMMSS>/report/           порівняльний звіт кількох сесій
  sample/                                     демонстраційний звіт на синтетичних даних
```

`sample/` будується з синтетичних фікстур (`benchmark/tests/fixtures`) і **не є виміром**:

```bash
python benchmark/report/build.py benchmark/tests/fixtures --out benchmark/results/sample
```

Перебудувати звіт для наявних результатів або порівняти кілька сесій:

```bash
python benchmark/report/build.py benchmark/results/20261205-120000-delivery
python benchmark/report/build.py benchmark/results/<limits-off-session> benchmark/results/<limits-on-session>
```
