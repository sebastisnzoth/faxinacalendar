'use strict';
const form=document.querySelector('#reserva');
const status=document.querySelector('#status');
let pendingId = null;
let pendingBody = null;
let sending = false;
function message(){
  const d=Object.fromEntries(new FormData(form));
  if(!d.cliente.trim()){status.textContent='Informe o nome do cliente.';return null;}
  if(d.inicio&&d.fim&&d.fim<=d.inicio){status.textContent='O horário final deve ser posterior ao inicial.';return null;}
  const date=d.data?d.data.split('-').reverse().join('/'):'A confirmar';
  return ['NOVA RESERVA — BERTHA','Cliente: '+d.cliente.trim(),'Data: '+date,'Início: '+(d.inicio||'A confirmar'),'Fim: '+(d.fim||'A confirmar'),'Endereço: '+(d.endereco.trim()||'A confirmar'),'Tipo: '+d.tipo,'Responsáveis sugeridos: '+(d.responsaveis.trim()||'A confirmar'),'Estado: Pendente de confirmação','Observações: '+(d.obs.trim()||'—')].join('\n');
}
form.addEventListener('submit',async event=>{
  event.preventDefault();
  if(sending)return;
  if(!message())return;
  const body=Object.fromEntries(new FormData(form));
  if(Boolean(body.inicio)!==Boolean(body.fim)){status.textContent='Informe os dois horários ou deixe ambos em branco.';return;}
  const code=document.querySelector('#codigo').value.trim();
  if(!code){status.textContent='Informe o código de acesso ou use o WhatsApp.';return;}
  const snapshot=JSON.stringify(body);
  if(pendingBody!==snapshot){pendingId=crypto.randomUUID();pendingBody=snapshot;}
  body.request_id=pendingId;
  sending=true;
  const button=form.querySelector('button[type="submit"]');
  button.disabled=true;
  status.textContent='Enviando…';
  try{
    const base=location.hostname.endsWith('github.io')?'https://faxinacalendar-backend.vercel.app':'';
    const response=await fetch(base+'/api/reservas',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+code},body:JSON.stringify(body),credentials:'omit'});
    const result=await response.json();
    if(!response.ok)throw new Error(result.error||'Não foi possível enviar.');
    pendingId=null;pendingBody=null;
    form.reset();
    document.querySelector('#codigo').value=code;
    status.textContent='Reserva enviada com sucesso! Nº '+result.id+'. Aguarde a confirmação.';
  }catch(err){status.textContent='Envio não confirmado. '+err.message+' Consulte o administrador antes de repetir.';}
  finally{sending=false;button.disabled=false;}
});
document.querySelector('#whatsapp').addEventListener('click',()=>{
  if(!form.reportValidity())return;
  const text=message();if(!text)return;
  status.textContent='Confirme o envio no WhatsApp. A agenda não foi atualizada automaticamente.';
  window.location.assign('https://wa.me/?text='+encodeURIComponent(text));
});
document.querySelector('#copiar').addEventListener('click',async()=>{if(!form.reportValidity())return;const text=message();if(!text)return;try{await navigator.clipboard.writeText(text);status.textContent='Reserva copiada. Cole a mensagem no WhatsApp.';}catch{status.textContent='Não foi possível copiar. Use Enviar pelo WhatsApp.';}});
