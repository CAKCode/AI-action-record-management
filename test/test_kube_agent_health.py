import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'bin/pod'))
import kube


class AgentHealth(unittest.TestCase):
    def test_dead_agent_live_shell_is_replaced_and_old_pid_generation_is_gone(self):
        old = {'metadata':{'uid':'old','labels':{kube.PREFIX+'generation':'old',kube.PREFIX+'session':'s'}},
               'status':{'phase':'Running','podIP':'192.0.2.1','containerStatuses':[
                   {'name':'codex','state':{'terminated':{'reason':'OOMKilled','exitCode':137}},'ready':False},
                   {'name':'shell','state':{'running':{}},'ready':True}]}}
        new = {'metadata':{'uid':'new','labels':{kube.PREFIX+'generation':'new',kube.PREFIX+'session':'s'}},
               'status':{'phase':'Running','podIP':'192.0.2.2','containerStatuses':[
                   {'name':'codex','state':{'running':{}},'ready':True}]}}
        with tempfile.TemporaryDirectory() as io, patch.object(kube,'reservation',return_value=1), \
             patch.object(kube,'slot_pod',return_value=old), patch.object(kube,'delete') as delete, \
             patch.object(kube,'manifest',return_value={}), patch.object(kube,'api',return_value=new):
            cfg={'io':io}
            self.assertIsNone(kube.endpoint(cfg,'s','old'))
            self.assertEqual(kube.ensure(cfg,'s',[]),'new')
            delete.assert_called_once_with(old)
        new['status']['containerStatuses'][0]['ready']=False
        with patch.object(kube,'lookup',return_value=new), self.assertRaisesRegex(RuntimeError,'not ready'):
            kube.endpoint({},'s','new')
