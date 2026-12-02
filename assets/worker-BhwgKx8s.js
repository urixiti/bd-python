(function(){"use strict";var d=`"""Runner condiviso: sorgente e test compilati separatamente, output limitato."""
import base64
import builtins
import contextlib
import io
import json
import linecache
import os
import random
import sqlite3
import sys
import traceback
import types
import unittest

_database_loaded = False
_workspace_snapshot = None
_STOP = '\\n[Output interrotto: raggiunto il limite.]\\n'
_BEFORE_TESTS = ("Il programma si ferma con un errore prima dei test: "
                 "correggi l'errore mostrato nel riquadro Risultato")
_NO_MORE_INPUT = 'Input terminati: il programma chiede più risposte di quelle disponibili'
_NO_INPUT_FOR_CASE = 'Input terminati: il programma chiede più risposte di quelle previste dal test'
_NO_INPUT_FOR_CHECK = ('Input terminati: premi Esegui, rispondi alle domande del programma '
                       'e ripeti Verifica')


class _WaitingInput(BaseException):
    """input() senza risposta in un'esecuzione interattiva: la pagina chiede la risposta e riesegue."""


class OutputBudget:
    def __init__(self, limit, lines, emit=None):
        self.remaining = min(limit, 65536)
        self.lines = min(lines, 1000)
        self.cut = False
        self.emit = emit

    def take(self, value):
        if self.cut:
            return ''
        raw = value.encode('utf-8', 'replace')
        kept = raw[:self.remaining].decode('utf-8', 'ignore')
        if kept.count('\\n') > self.lines:
            kept = ''.join(kept.splitlines(True)[:self.lines])
        self.remaining -= len(kept.encode('utf-8'))
        self.lines -= kept.count('\\n')
        if kept != value:
            self.cut = True
            kept += _STOP
        return kept


class LimitedText(io.TextIOBase):
    def __init__(self, budget, stream):
        self.budget = budget
        self.stream = stream
        self.parts = []

    def write(self, value):
        kept = self.budget.take(value)
        if kept:
            self.parts.append(kept)
            if self.budget.emit:
                self.budget.emit(self.stream, kept)
        return len(value)

    def get(self):
        return ''.join(self.parts)


def _input_queue(text, output, waiting=None, exhausted=_NO_MORE_INPUT):
    normalized = text.replace('\\r\\n', '\\n').replace('\\r', '\\n')
    lines = normalized.split('\\n') if normalized else []
    if normalized.endswith('\\n'):
        lines.pop()

    def read(prompt=''):
        if prompt:
            output.write(str(prompt))
        if not lines:
            if waiting is not None:
                # Si ricorda dove finisce l'output: se il programma intercetta l'eccezione e prosegue,
                # quello che stampa dopo non si mostra (la risposta non c'è ancora).
                waiting.setdefault('parts', len(output.parts))
                raise _WaitingInput()
            raise EOFError(exhausted)
        answer = lines.pop(0)
        output.write(answer + '\\n')
        return answer

    return read


def _traceback(exc):
    # Filtriamo gli stack strutturati, conservando righe, caret e catene.
    formatted = traceback.TracebackException.from_exception(exc)

    def clean(item):
        item.stack = traceback.StackSummary.from_list(
            frame for frame in item.stack if frame.filename == 'esercizio.py'
        )
        for linked in (item.__cause__, item.__context__):
            if linked:
                clean(linked)
        for child in getattr(item, 'exceptions', None) or []:
            clean(child)

    clean(formatted)
    return ''.join(formatted.format())


def _db_filename(request):
    # Il nome con cui il programma apre il database (es. "universita.db"): solo un nome di file
    # nella cartella di lavoro, mai un percorso; se manca o non è valido resta "database.db".
    name = os.path.basename(str(request.get('databaseFilename') or ''))
    return name if name and not name.startswith('.') else 'database.db'


def _write_db(encoded, filename='database.db'):
    # Rimuovere anche i sidecar evita residui di un'esecuzione SQLite precedente.
    for name in (filename, filename + '-wal', filename + '-shm', filename + '-journal'):
        if os.path.exists(name):
            os.remove(name)
    if encoded:
        with open(filename, 'wb') as handle:
            handle.write(base64.b64decode(encoded))


@contextlib.contextmanager
def _connections():
    original = sqlite3.connect
    opened = []

    def connect(*args, **kwargs):
        connection = original(*args, **kwargs)
        opened.append(connection)
        return connection

    sqlite3.connect = connect
    try:
        yield
    finally:
        sqlite3.connect = original
        for connection in opened:
            connection.close()


def _save_workspace():
    files = {}
    for folder, _, names in os.walk('/workspace'):
        for name in names:
            path = os.path.join(folder, name)
            if path != '/workspace/esercizio.py':
                with open(path, 'rb') as handle:
                    files[path] = handle.read()
    return files


def _restore_workspace(files):
    for folder, _, names in os.walk('/workspace', topdown=False):
        for name in names:
            path = os.path.join(folder, name)
            if path != '/workspace/esercizio.py' and path not in files:
                os.remove(path)
    for path, data in files.items():
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as handle:
            handle.write(data)


def _execute(source, stdin, output, errors, main=True, waiting=None, exhausted=_NO_MORE_INPUT):
    linecache.cache['esercizio.py'] = (len(source), None, source.splitlines(True), 'esercizio.py')
    module = types.ModuleType('esercizio')
    module.__file__ = 'esercizio.py'
    module.__dict__['__name__'] = '__main__' if main else 'esercizio'
    old_input = builtins.input
    builtins.input = _input_queue(stdin, output, waiting, exhausted)
    try:
        with open('/workspace/esercizio.py', 'w', encoding='utf-8') as handle:
            handle.write(source)
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            exec(compile(source, 'esercizio.py', 'exec'), module.__dict__)
        return module, None
    except BaseException as exc:
        if waiting is not None and 'parts' in waiting:
            return module, None
        return module, _traceback(exc)
    finally:
        builtins.input = old_input


def _run_case(source, case, database, out, err, default_input, filename='database.db'):
    os.chdir('/workspace')
    _write_db(database, filename)
    exhausted = _NO_INPUT_FOR_CASE if 'stdin' in case else _NO_INPUT_FOR_CHECK
    with _connections():
        student, problem = _execute(source, case.get('stdin', default_input), out, err, main=False,
                                    exhausted=exhausted)
        if problem:
            return 'error', _BEFORE_TESTS, problem
        sys.modules['esercizio'] = student
        old_input = builtins.input
        builtins.input = _input_queue(case.get('stdin', default_input), out, exhausted=exhausted)
        try:
            namespace = {'student': student, 'student_stdout': out.get(), '__name__': 'test_pubblici'}
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                if case['kind'] == 'assert':
                    exec(compile(case['code'], 'test_pubblici/%s.py' % case['id'], 'exec'), namespace)
                else:
                    test_module = types.ModuleType('test_pubblici')
                    test_module.__dict__.update(namespace)
                    exec(compile(case['code'], 'test_pubblici/%s.py' % case['id'], 'exec'), test_module.__dict__)
                    suite = unittest.defaultTestLoader.loadTestsFromModule(test_module)
                    if suite.countTestCases() == 0:
                        raise RuntimeError('Configurazione test: nessun test unittest trovato.')
                    # unittest usa lo stesso filtro dei traceback del runner.
                    class PublicResult(unittest.TestResult):
                        def _exc_info_to_string(self, err_info, test):
                            return _traceback(err_info[1])
                    result = PublicResult()
                    suite.run(result)
                    if result.errors:
                        return 'error', case['failureMessage'], '\\n'.join(detail for _, detail in result.errors)
                    if result.failures:
                        return 'failed', case['failureMessage'], '\\n'.join(detail for _, detail in result.failures)
            return 'passed', '', ''
        except AssertionError as exc:
            return 'failed', case.get('failureMessage', 'Test non superato.'), _traceback(exc)
        except BaseException as exc:
            return 'error', case.get('failureMessage', 'Errore durante il test.'), _traceback(exc)
        finally:
            builtins.input = old_input
            sys.modules.pop('esercizio', None)


def run_playground(request, emit=None):
    global _database_loaded, _workspace_snapshot
    source = request.get('code', '')
    database = request.get('databaseBase64', '')
    filename = _db_filename(request)
    budget = OutputBudget(request.get('outputBytes', 65536), request.get('outputLines', 1000), emit)
    out = LimitedText(budget, 'stdout')
    err = LimitedText(budget, 'stderr')
    os.chdir('/workspace')
    checking = request.get('tests') is not None
    if checking or not _database_loaded or request.get('resetDatabase'):
        _write_db(database, filename)
        _database_loaded = True
    answer = {}
    if checking:
        cases = []
        shown_inputs = set()
        try:
            for group in request['tests'].get('groups', []):
                for case in group.get('cases', []):
                    # Ogni caso riesegue il programma: il suo output si mostra una volta sola per ogni input diverso,
                    # i casi successivi lo rieseguono in silenzio (student_stdout resta disponibile al test).
                    case_input = case.get('stdin', request.get('input', ''))
                    repeated = case_input in shown_inputs
                    shown_inputs.add(case_input)
                    case_budget = OutputBudget(request.get('outputBytes', 65536), request.get('outputLines', 1000)) if repeated else budget
                    case_out = LimitedText(case_budget, 'stdout')
                    case_err = LimitedText(case_budget, 'stderr')
                    status, message, detail = _run_case(source, case, database, case_out, case_err, request.get('input', ''), filename)
                    if not repeated:
                        out.parts.extend(case_out.parts)
                        err.parts.extend(case_err.parts)
                    detail = budget.take(detail)
                    cases.append({'id': case['id'], 'groupId': group['id'], 'status': status, 'message': message, 'detail': detail})
                    if message == _BEFORE_TESTS and 'error' not in answer:
                        answer['error'] = detail
        finally:
            os.chdir('/workspace')
            _write_db(database, filename)
        answer['cases'] = cases
    else:
        # Esecuzione interattiva: quando input() non ha risposta il programma si ferma e la pagina la chiede;
        # poi lo riesegue dall'inizio con tutte le risposte date, sugli stessi file e con lo stesso seme casuale.
        waiting = {} if request.get('interactive') else None
        if waiting is not None:
            if request.get('continuation') and _workspace_snapshot is not None:
                _restore_workspace(_workspace_snapshot)
            else:
                _workspace_snapshot = _save_workspace()
        if request.get('seed') is not None:
            random.seed(request['seed'])
        with _connections():
            _, problem = _execute(source, request.get('input', ''), out, err, waiting=waiting)
        if waiting and 'parts' in waiting:
            del out.parts[waiting['parts']:]
            answer['waitingInput'] = True
        elif problem:
            answer['error'] = budget.take(problem)
    answer.update(stdout=out.get(), stderr=err.get(), truncated=budget.cut)
    return answer


def run_playground_json(request_json, emit=None):
    return run_playground(json.loads(request_json), emit)
`;let e;self.onmessage=async t=>{var o;try{let s=function(){for(const n of["stdout","stderr"])for(;i[n];){const r=i[n].slice(0,1e3);i[n]=i[n].slice(1e3),self.postMessage({type:"output",id:u,stream:n,text:r})}l=Date.now()},c=function(n,r){i[n]+=r,(i[n].length>=1e3||r.includes(`
`)||Date.now()-l>=50)&&s()};if(t.data.type==="init"){importScripts(t.data.assets.pyodideJs),e=await loadPyodide({indexURL:t.data.assets.indexURL}),await e.loadPackage(t.data.assets.sqliteWheel),e.FS.mkdirTree("/workspace"),await e.runPythonAsync(d),self.postMessage({type:"ready"});return}if(!e)throw new Error("Python non è ancora pronto.");const{id:u,request:p}=t.data;e.globals.set("playground_request_json",JSON.stringify(p));let i={stdout:"",stderr:""},l=0;e.globals.set("playground_emit",c);const a=await e.runPythonAsync("run_playground_json(playground_request_json, playground_emit)");s(),e.globals.delete("playground_emit");const _=a.toJs({dict_converter:Object.fromEntries});(o=a.destroy)==null||o.call(a),self.postMessage({type:"result",id:u,result:_})}catch(s){self.postMessage({type:"error",id:t.data.type==="execute"?t.data.id:void 0,message:s instanceof Error?s.message:String(s)})}}})();
