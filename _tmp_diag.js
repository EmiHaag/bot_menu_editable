const svc=require('./app/src/services/pdfCatalogService.js');
const cfg={catalogoRespuestaHabilitada:true,archivos:[{tipo:'pdf',estadoExtraccion:'ok',nombre:'LIQUIDOS.pdf',filasCatalogo:[{descripcion:'AGUA DESTILADA',codigo:'330',precio:'$380',stock:'DISPONIBLE',imagenUrl:null}]}]};
const ctx=[{pregunta:'tenes agua destilada ?',respuesta:'Tenemos AGUA DESTILADA (código 330) a $380. Stock: DISPONIBLE.',producto:'AGUA DESTILADA'}];
(async()=>{
  const r=await svc.matchDeterministaCatalogo({text:'de cuanto es de 1 litro ?',cfg,contextoPrevio:ctx});
  console.log(r);
})().catch(e=>{console.error(e); process.exit(1);});
