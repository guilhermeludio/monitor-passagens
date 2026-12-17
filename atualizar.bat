@echo off
chcp 65001 >nul
title Atualizar monitor de passagens
cd /d "%~dp0"
where git >nul 2>nul || (echo Git nao encontrado. & pause & exit /b 1)
if exist workflow-monitor.yml (
  if not exist .github\workflows mkdir .github\workflows
  move /y workflow-monitor.yml .github\workflows\monitor.yml >nul
  echo Agendamento atualizado.
)
git rm -q --cached --ignore-unmatch README.md >nul 2>nul
if exist README.md del /q README.md
git add -A
git commit -q -m "Atualiza monitor"
git pull --rebase -q
if errorlevel 1 (echo. & echo Deu conflito ao baixar as mudancas do GitHub. Me mande um print desta janela. & pause & exit /b 1)
git push -q
if errorlevel 1 (echo. & echo Nao consegui enviar. Me mande um print desta janela. & pause & exit /b 1)
echo.
echo Pronto! Mudancas enviadas para o GitHub.
pause
