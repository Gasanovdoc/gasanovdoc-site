from pathlib import Path
from unittest.mock import patch, MagicMock
from tempfile import TemporaryDirectory
import unittest, json, indexnow as ix

class TestIndexNow(unittest.TestCase):
    def setUp(self):
        tmp=TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store=Path(tmp.name)
        self.new=self.store/'release-a'/'site'
        self.old=self.store/'release-b'/'site'
        self.write(self.old,{'/':'1','/lechenie/':'0','/en/':'removed'})
        self.write(self.new,{'/':'1','/lechenie/':'1','/pacientam/':'added'})
        (self.new.parent/'previous').symlink_to(self.old)
        self.key=ix.prepare(self.store,self.new)

    def write(self,root,entries):
        root.mkdir(exist_ok=True,parents=True)
        for path,body in entries.items():
            f=root/path[1:]/'index.html'
            f.parent.mkdir(exist_ok=True)
            f.write_text('<main>'+body+'</main>')
        (root/'sitemap-index.xml').write_text('<x><loc>'+ix.BASE+'/sitemap-0.xml</loc></x>')
        (root/'sitemap-0.xml').write_text('<x>'+''.join('<loc>'+ix.BASE+p+'</loc>' for p in entries)+'</x>')

    def test_no_change(self):
        with patch('urllib.request.urlopen') as http:
            self.write(self.new,{'/':'1','/lechenie/':'0','/en/':'removed'})
            ix.send(self.new)
            http.assert_not_called()

    def test_public_changes_only(self):
        check=MagicMock()
        check.__enter__.return_value.geturl.return_value=ix.BASE+'/'+self.key+'.txt'
        check.__enter__.return_value.read.return_value=self.key.encode()
        response=MagicMock()
        response.__enter__.return_value.status=202
        with patch('urllib.request.urlopen',side_effect=[check,response]) as http:
            ix.send(self.new)
            payload=json.loads(http.call_args.args[0].data)
            self.assertEqual(payload['urlList'],[ix.BASE+p for p in ['/en/','/lechenie/','/pacientam/']])
            self.assertEqual(payload['key'],self.key)

    def test_bad_path(self):
        for path in ['/api/zayavka','/lechenie/?test=1','/lechenie/../','/upload/']:
            (self.new/'sitemap-0.xml').write_text('<x><loc>'+ix.BASE+path+'</loc></x>')
            with self.assertRaises(ValueError): ix.pages(self.new)

    def test_wrong_key(self):
        with patch('urllib.request.urlopen') as http:
            with self.assertRaises(ValueError): ix.send(self.new)
            self.assertEqual(http.call_count,1)

    def test_network_failure(self):
        with patch('urllib.request.urlopen',side_effect=TimeoutError()):
            with self.assertRaises(TimeoutError): ix.send(self.new)
            self.assertTrue((self.new/'index.html').exists())

if __name__=='__main__': unittest.main()
