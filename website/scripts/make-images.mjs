import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {write,parse,COMPRESSED_TS} from '../packages/dicom/src/dicom.js';
const hash=b=>createHash('sha256').update(b).digest('hex');
const uid=s=>'2.25.'+BigInt('0x'+hash(s).slice(0,32));
const [plan,source,output]=process.argv.slice(2);
const result={};
for(const [acc,st] of Object.entries(JSON.parse(fs.readFileSync(plan)))){
 const study=uid('study'+acc),series=uid('series'+acc);
 const assets={},instance=[];
 for(const [i,image] of st.images.entries()){
  const jpg=fs.readFileSync(source+'/'+image.jpeg);
  assert.equal(hash(jpg),image.jpeg);
  const sop=uid(acc+image.jpeg),cls='1.2.840.10008.5.1.4.1.1.7';
  const bytes=Buffer.from(write({StudyInstanceUID:study,SeriesInstanceUID:series,SOPInstanceUID:sop,SOPClassUID:cls,
   AccessionNumber:acc,Modality:'DX',PatientID:st.mrn,InstanceNumber:String(i+1),Rows:image.rows,Columns:image.cols,
   SamplesPerPixel:1,PhotometricInterpretation:'MONOCHROME2',BitsAllocated:8,BitsStored:8,HighBit:7,PixelRepresentation:0,
   PixelData:{encapsulated:true,fragments:[jpg]}},{transferSyntax:COMPRESSED_TS.JPEG_BASELINE}));
  const check=parse(bytes);
  assert.equal(check.str('StudyInstanceUID'),study);
  assert.equal(check.num('Rows'),image.rows);
  assert(check.get('PixelData').fragments[0].subarray(0,jpg.length).equals(jpg));
  assets[study+'/'+series+'/'+sop+'.dcm']=bytes.toString('base64');
  instance.push({uid:sop,number:i+1,title:image.view,sopClass:{system:'urn:ietf:rfc:3986',code:'urn:oid:'+cls}});
 }
 result[acc]={study,series,instance};
 fs.writeFileSync(output+'/'+acc+'.json',JSON.stringify(assets),{mode:0o600});
}
fs.writeFileSync(output+'/studies.json',JSON.stringify(result),{mode:0o600});
