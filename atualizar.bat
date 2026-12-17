@echo off
chcp 65001 >nul
title Atualizar monitor de passagens
cd /d "%~dp0"
where git >nul 2>nul
if errorlevel 1 goto semgit
if not exist workflow-monitor.yml goto passo2
if not exist .github\workflows mkdir .github\workflows
move /y workflow-monitor.yml .github\workflows\monitor.yml >nul
echo Agendamento atualizado.
:passo2
git rm -q --cached --ignore-unmatch README.md >nul 2>nul
if exist README.md del /q README.md
git add -A
git commit -q -m "Atualiza monitor" >nul 2>nul
echo Baixando mudancas do GitHub...
git pull --rebase -q
if errorlevel 1 goto erropull
echo Enviando para o GitHub...
git push -q
if errorlevel 1 goto erropush
echo.
echo Pronto! Mudancas enviadas para o GitHub.
pause
exit /b 0
:semgit
echo Git nao encontrado.
pause
exit /b 1
:erropull
echo.
echo Nao consegui baixar as mudancas do GitHub - conexao ou conflito. Rode de novo; se repetir, me mande um print desta janela.
pause
exit /b 1
:erropush
echo.
echo Nao consegui enviar para o GitHub. Rode de novo; se repetir, me mande um print desta janela.
pause
exit /b 1
